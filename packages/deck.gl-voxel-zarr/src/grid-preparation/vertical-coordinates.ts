/**
 * @file Handles physical Z coordinates shared by volume and cells.
 *
 * Heights can be uneven or differ by column so array indices alone cannot
 * describe their physical positions. Volume rendering needs evenly spaced
 * heights in its 3D texture and can request resampling. Cells can keep the
 * stored height intervals without resampling.
 */

import {
  type AbsolutePath,
  get,
  type NumberDataType,
  open,
  root,
  slice,
  type Array as ZarrArray,
} from 'zarrita';
import { readDimensionNames } from '../arrays/array-interpretation.js';
import { type CoordinateMetadata, getVerticalScale } from '../arrays/coordinate-metadata.js';
import { decodeValue, isMissingValue, readValueMetadata } from '../arrays/value-decoding.js';
import {
  GridSampleStatus,
  type GridVerticalAxis,
  type GridVerticalCoordinates,
  type PreparedGrid,
} from './grid-types.js';
import { type GridReadContext, getFieldDimensionIndices, readGridArray } from './read-array.js';

// Converting units can turn the same height into two slightly different numbers.
// For example one calculation may give 10 and another 10.000000000000002.
// Allow eight times JavaScript's basic rounding error when comparing heights.
// This small allowance grows with the height value. It does not mean eight meters.
const HEIGHT_ROUNDING_UNITS = 8;

// Stored heights may have small rounding errors even when layers are evenly
// spaced. Allow a difference up to 0.001 percent of the layer spacing. For layers
// 10 meters apart this allows 0.0001 meters or 0.1 millimeters. Larger differences
// mean the layers need resampling before volume rendering.
const REGULAR_AXIS_RELATIVE_TOLERANCE = 1e-5;

/**
 * Reads selected heights or depths in meters with positive values pointing up.
 * A shared axis has one center per Z level. Column heights use the same order as grid values.
 * Plain Zarr uses explicit placement when no physical coordinate array is supplied.
 * Missing column heights stay NaN. A shared axis cannot contain missing positions.
 * Returned arrays are separate from the cached chunks. Changing them does not change the cache.
 * @param dimensions - Selected sample counts in XYZ order.
 * @throws If coordinates are invalid or heights repeat or change direction within a column.
 */
export async function readVerticalCoordinates(
  context: GridReadContext,
  dimensions: readonly [number, number, number],
): Promise<GridVerticalCoordinates> {
  const [width, height, depth] = dimensions;
  const coordinates = context.field.coordinates.filter((coordinate) => coordinate.role === 'z');

  if (coordinates.length > 1) {
    throw new Error('Select one physical vertical coordinate.');
  }

  const coordinate = coordinates[0];

  if (context.options.verticalBounds) {
    const intervals = context.options.verticalBounds;

    if (coordinate) {
      throw new Error('Use either physical coordinate arrays or explicit vertical bounds.');
    }

    const storedDepth = context.field.dimensions.find((dimension) => dimension.role === 'z')?.size;

    if (intervals.length !== storedDepth) {
      throw new Error('Explicit vertical bounds must contain one pair per native Z cell.');
    }

    const bounds = new Float64Array(depth * 2);
    const centers = new Float64Array(depth);

    for (let z = 0; z < depth; z++) {
      const pair = intervals[context.options.region.start[2] + z * context.step[2]];

      bounds[z * 2] = pair?.[0] ?? Number.NaN;
      bounds[z * 2 + 1] = pair?.[1] ?? Number.NaN;
      centers[z] = ((pair?.[0] ?? Number.NaN) + (pair?.[1] ?? Number.NaN)) / 2;
    }

    validateVerticalIntervals(centers, bounds);

    if (!areVerticalCentersMonotonic(centers, 1, false)) {
      throw new Error('Explicit vertical bounds must follow one depth or height direction.');
    }

    return { layout: 'axis', centers, bounds };
  }

  if (!coordinate) {
    const placement = context.options.placement;

    if (!placement) {
      throw new Error('A GeoZarr grid requires physical height or depth coordinates.');
    }

    const spacing = placement.spacing[2] * context.step[2];
    const firstCenter =
      placement.origin[2] + (context.options.region.start[2] + 0.5) * placement.spacing[2];
    const regular = { origin: firstCenter - spacing / 2, spacing, count: depth };

    validateGridVerticalAxis(regular);

    const result: GridVerticalCoordinates = {
      layout: 'axis',
      regular,
      centers: Float64Array.from(
        { length: depth },
        (_, z) =>
          placement.origin[2] +
          (context.options.region.start[2] + z * context.step[2] + 0.5) * placement.spacing[2],
      ),
    };

    if (!result.centers.every(Number.isFinite)) {
      throw new Error('Vertical placement produces non-finite meter coordinates.');
    }

    return result;
  }

  const array = coordinate.array;

  if (!array.is('number')) {
    throw new Error('Physical coordinates must contain numeric values.');
  }

  const fieldDimensionIndices = getFieldDimensionIndices(context.field, array);
  // Rank alone does not make heights vary by column. For example [time, z]
  // still becomes one shared axis after selecting the requested time index.
  const hasColumnHeights = fieldDimensionIndices.some((index) =>
    ['x', 'y'].includes(context.field.dimensions[index]?.role ?? ''),
  );

  if (coordinate.boundsPath && array.shape.length !== 1) {
    throw new Error('Vertical interval bounds currently require a one-dimensional coordinate.');
  }

  const readCoordinate = await readGridArray(array, fieldDimensionIndices, context);
  const scale = getVerticalScale(coordinate);
  const columnCount = hasColumnHeights ? width * height : 1;
  const centers = new Float64Array(columnCount * depth);

  for (let z = 0; z < depth; z++) {
    for (let index = 0; index < columnCount; index++) {
      const value = readCoordinate(index % width, Math.floor(index / width), z) * scale;

      centers[z * columnCount + index] = Number.isFinite(value) ? value : Number.NaN;
    }
  }

  if (!areVerticalCentersMonotonic(centers, columnCount, hasColumnHeights)) {
    throw new Error(
      'Physical vertical centers must be finite and strictly monotonic within each column.',
    );
  }

  if (!coordinate.boundsPath) {
    return { layout: hasColumnHeights ? 'columns' : 'axis', centers };
  }

  const bounds = await readVerticalBounds(array, coordinate.boundsPath, centers, scale, context);

  return { layout: 'axis', centers, bounds };
}

/**
 * Reads the two cell edges attached to each selected Z coordinate.
 * Bounds inherit the coordinate's units and direction but use their own scale and offset.
 * Returned pairs use meters with positive up and keep their stored edge order.
 * @throws If dimensions or inherited attributes disagree or intervals overlap.
 */
async function readVerticalBounds(
  array: ZarrArray<NumberDataType>,
  boundsPath: AbsolutePath,
  centers: Float64Array,
  scale: number,
  context: GridReadContext,
): Promise<Float64Array> {
  const boundsArray = await open(root(array.store).resolve(boundsPath), {
    kind: 'array',
    signal: context.signal,
  });

  if (
    !boundsArray.is('number') ||
    boundsArray.shape.length !== 2 ||
    boundsArray.shape[0] !== array.shape[0] ||
    boundsArray.shape[1] !== 2
  ) {
    throw new Error(
      'Vertical bounds must match the coordinate and have two endpoints in the same units.',
    );
  }

  const coordinateName = readDimensionNames(array)[0];
  const boundsName = readDimensionNames(boundsArray)[0];

  if (coordinateName != null && boundsName != null && coordinateName !== boundsName) {
    throw new Error('Vertical bounds must use the coordinate dimension followed by its endpoints.');
  }

  for (const name of ['units', 'positive', 'axis', 'standard_name']) {
    const declared = boundsArray.attrs[name];

    if (declared !== undefined && declared !== array.attrs[name]) {
      throw new Error(`Vertical boundary attribute ${name} must match its coordinate.`);
    }
  }

  const metadata = readValueMetadata(boundsArray);
  const raw = await get(
    context.options.cache.wrapArray(boundsArray, { priority: context.options.priority ?? 0 }),
    [slice(context.options.region.start[2], context.options.region.end[2], context.step[2]), null],
    { signal: context.signal },
  );

  context.signal.throwIfAborted();

  const bounds = new Float64Array(centers.length * 2);

  for (let z = 0; z < centers.length; z++) {
    for (let vertex = 0; vertex < 2; vertex++) {
      const offset = z * (raw.stride[0] ?? 0) + vertex * (raw.stride[1] ?? 0);

      bounds[z * 2 + vertex] = decodeValue(raw.data[offset] ?? Number.NaN, metadata) * scale;
    }
  }

  validateVerticalIntervals(centers, bounds);

  return bounds;
}

function validateVerticalIntervals(centers: Float64Array, bounds: Float64Array): void {
  for (let z = 0; z < centers.length; z++) {
    const low = Math.min(bounds[z * 2] ?? Number.NaN, bounds[z * 2 + 1] ?? Number.NaN);
    const high = Math.max(bounds[z * 2] ?? Number.NaN, bounds[z * 2 + 1] ?? Number.NaN);
    const center = centers[z] ?? Number.NaN;

    if (
      !Number.isFinite(low) ||
      !Number.isFinite(high) ||
      low >= high ||
      center < low ||
      center > high
    ) {
      throw new Error('Vertical interval endpoints must be finite and contain their center.');
    }

    if (z > 0) {
      const previousLow = Math.min(bounds[z * 2 - 2] ?? 0, bounds[z * 2 - 1] ?? 0);
      const previousHigh = Math.max(bounds[z * 2 - 2] ?? 0, bounds[z * 2 - 1] ?? 0);

      if (low < previousHigh && high > previousLow) {
        throw new Error('Vertical intervals must not overlap.');
      }
    }
  }
}

/** Physical edges of one cell on a shared height or depth axis. Missing neighbors leave NaN edges. */
export function getAxisCellBounds(
  vertical: GridVerticalCoordinates,
  index: number,
): readonly [number, number] {
  if (vertical.bounds) {
    return [vertical.bounds[index * 2] ?? Number.NaN, vertical.bounds[index * 2 + 1] ?? Number.NaN];
  }

  if (vertical.regular) {
    const { origin, spacing } = vertical.regular;

    return [origin + index * spacing, origin + (index + 1) * spacing];
  }

  if (vertical.centers.length === 1) {
    throw new Error(
      'A single native height requires interval bounds or explicit regular vertical sampling.',
    );
  }

  // Coordinate centers alone do not declare thickness. Use midpoints between
  // adjacent centers and extend each outside edge by half its nearest spacing.
  // A missing neighbor stays NaN so no cell is drawn across an unknown interval.
  const center = vertical.centers[index] ?? Number.NaN;
  const previous = vertical.centers[index - 1] ?? Number.NaN;
  const next = vertical.centers[index + 1] ?? Number.NaN;

  return [
    index === 0 ? center - (next - center) / 2 : (previous + center) / 2,
    index === vertical.centers.length - 1 ? center + (center - previous) / 2 : (center + next) / 2,
  ];
}

type VerticalGridSamples = Pick<PreparedGrid, 'values' | 'readiness' | 'vertical'>;

/**
 * Samples each column at the requested regular heights or depths.
 * Point samples blend neighboring levels. Intervals use the
 * value whose bounds contain the target height.
 * Source and target coordinates can increase or decrease.
 * Values outside the stored range stay missing.
 * A missing endpoint stays missing even if the other endpoint has not loaded yet.
 * @param columnCount - Number of XY samples in one Z plane.
 * @param sourceDepth - Number of source Z samples before resampling.
 * @param targetCoordinates - Centers already created for targetAxis in meters with positive up.
 * @returns New value and status arrays with the supplied target coordinates.
 */
export function resampleVerticalSamples(
  source: VerticalGridSamples,
  columnCount: number,
  sourceDepth: number,
  targetAxis: GridVerticalAxis,
  targetCoordinates: GridVerticalCoordinates,
): VerticalGridSamples {
  const values = new Float32Array(columnCount * targetAxis.count).fill(Number.NaN);
  const readiness = new Uint8Array(values.length);
  const centers = targetCoordinates.centers;
  const heightAt = (column: number, z: number): number =>
    source.vertical.centers[source.vertical.layout === 'axis' ? z : column + z * columnCount] ??
    Number.NaN;
  const writeSample = (
    column: number,
    outputLevel: number,
    firstLevel: number,
    secondLevel = firstLevel,
    weight = 0,
  ): void => {
    const firstOffset = column + firstLevel * columnCount;
    const secondOffset = column + secondLevel * columnCount;
    const targetIndex = column + outputLevel * columnCount;
    const firstStatus = source.readiness[firstOffset];
    const secondStatus = source.readiness[secondOffset];

    // (Gjore): Once either endpoint is known to be missing no later chunk can
    // make this blend valid. Keep Missing distinct from Unread for progress updates.
    if (firstStatus === GridSampleStatus.Missing || secondStatus === GridSampleStatus.Missing) {
      readiness[targetIndex] = GridSampleStatus.Missing;

      return;
    }

    if (firstStatus === GridSampleStatus.Unread || secondStatus === GridSampleStatus.Unread) {
      readiness[targetIndex] = GridSampleStatus.Unread;

      return;
    }

    if (firstStatus !== GridSampleStatus.Valid || secondStatus !== GridSampleStatus.Valid) {
      readiness[targetIndex] = GridSampleStatus.Missing;

      return;
    }

    const value = Math.fround(
      (source.values[firstOffset] ?? Number.NaN) * (1 - weight) +
        (source.values[secondOffset] ?? Number.NaN) * weight,
    );

    values[targetIndex] = Number.isFinite(value) ? value : Number.NaN;
    readiness[targetIndex] = Number.isFinite(value)
      ? GridSampleStatus.Valid
      : GridSampleStatus.Missing;
  };

  for (let column = 0; column < columnCount; column++) {
    let firstValidLevel = 0;
    let lastValidLevel = sourceDepth - 1;

    while (firstValidLevel < sourceDepth && !Number.isFinite(heightAt(column, firstValidLevel))) {
      firstValidLevel++;
    }

    while (
      lastValidLevel >= firstValidLevel &&
      !Number.isFinite(heightAt(column, lastValidLevel))
    ) {
      lastValidLevel--;
    }

    const sourceAscending = heightAt(column, firstValidLevel) <= heightAt(column, lastValidLevel);
    const outputAscending = targetAxis.spacing > 0;

    // (Gjore): Walk source levels in the output direction so the next output
    // height continues this search instead of scanning the whole column again.
    const levelStep = sourceAscending === outputAscending ? 1 : -1;
    let previousLevel = levelStep === 1 ? firstValidLevel : lastValidLevel;
    let nextLevel = previousLevel;

    for (let outputLevel = 0; outputLevel < targetAxis.count; outputLevel++) {
      const targetHeight = centers[outputLevel] ?? Number.NaN;
      const outputIndex = column + outputLevel * columnCount;

      readiness[outputIndex] = GridSampleStatus.Missing;

      if (firstValidLevel > lastValidLevel) {
        continue;
      }

      if (source.vertical.bounds) {
        while (previousLevel >= firstValidLevel && previousLevel <= lastValidLevel) {
          const firstEdge = source.vertical.bounds[previousLevel * 2] ?? Number.NaN;
          const secondEdge = source.vertical.bounds[previousLevel * 2 + 1] ?? Number.NaN;
          const low = Math.min(firstEdge, secondEdge);
          const high = Math.max(firstEdge, secondEdge);

          // (Gjore): Include the lower edge but leave out the upper edge so a
          // height at a shared boundary belongs to one cell only. This also works for depths.
          if (compareHeights(targetHeight, low) >= 0 && compareHeights(targetHeight, high) < 0) {
            writeSample(column, outputLevel, previousLevel);
            break;
          }

          if (
            targetAxis.spacing > 0
              ? compareHeights(targetHeight, low) < 0
              : compareHeights(targetHeight, high) >= 0
          ) {
            break;
          }

          previousLevel += levelStep;
        }

        continue;
      }

      while (
        nextLevel >= firstValidLevel &&
        nextLevel <= lastValidLevel &&
        (targetAxis.spacing > 0
          ? compareHeights(heightAt(column, nextLevel), targetHeight) < 0
          : compareHeights(heightAt(column, nextLevel), targetHeight) > 0)
      ) {
        previousLevel = nextLevel;
        nextLevel += levelStep;

        while (
          nextLevel >= firstValidLevel &&
          nextLevel <= lastValidLevel &&
          !Number.isFinite(heightAt(column, nextLevel))
        ) {
          nextLevel += levelStep;
        }
      }

      if (nextLevel < firstValidLevel || nextLevel > lastValidLevel) {
        continue;
      }

      const previousHeight = heightAt(column, previousLevel);
      const nextHeight = heightAt(column, nextLevel);

      if (compareHeights(targetHeight, previousHeight) === 0) {
        writeSample(column, outputLevel, previousLevel);
      } else if (compareHeights(targetHeight, nextHeight) === 0) {
        writeSample(column, outputLevel, nextLevel);
      } else if (previousLevel !== nextLevel && Math.abs(nextLevel - previousLevel) === 1) {
        // (Gjore): Blend only adjacent native levels. Known heights on both
        // sides of a missing level do not give us permission to fill that gap.
        const weight = (targetHeight - previousHeight) / (nextHeight - previousHeight);

        writeSample(column, outputLevel, previousLevel, nextLevel, weight);
      }
    }
  }

  return { values, readiness, vertical: targetCoordinates };
}

/**
 * Compares heights with a small allowance for floating-point rounding.
 * Unit conversion and interpolation can round the same height differently.
 * @returns -1 below or 0 within tolerance or 1 above the second position.
 */
function compareHeights(first: number, second: number): number {
  const tolerance =
    HEIGHT_ROUNDING_UNITS * Number.EPSILON * Math.max(1, Math.abs(first), Math.abs(second));

  return Math.abs(first - second) <= tolerance ? 0 : Math.sign(first - second);
}

/**
 * Creates centers and cell edges for a regular axis in meters with positive up.
 * Each pair stores a cell's starting edge and ending edge in axis order.
 * The caller must validate the axis and check allocation limits first.
 */
export function createRegularVerticalCoordinates(
  target: GridVerticalAxis,
): GridVerticalCoordinates {
  const centers = new Float64Array(target.count);
  const bounds = new Float64Array(target.count * 2);

  for (let level = 0; level < target.count; level++) {
    centers[level] = target.origin + (level + 0.5) * target.spacing;
    bounds[level * 2] = target.origin + level * target.spacing;
    bounds[level * 2 + 1] = target.origin + (level + 1) * target.spacing;
  }

  return {
    layout: 'axis',
    regular: { ...target },
    centers,
    bounds,
  };
}

/**
 * Checks evenly spaced heights before creating their arrays. At very large
 * heights JavaScript may round two nearby positions to the same number.
 * @throws If the count or height limits are invalid or two positions round to the same number.
 */
export function validateGridVerticalAxis(axis: GridVerticalAxis): void {
  const end = axis.origin + axis.count * axis.spacing;

  if (
    !Number.isSafeInteger(axis.count) ||
    axis.count < 1 ||
    !Number.isFinite(axis.origin) ||
    !Number.isFinite(axis.spacing) ||
    axis.spacing === 0 ||
    !Number.isFinite(end)
  ) {
    throw new Error(
      'Regular vertical cells require finite meter bounds and a positive integer count.',
    );
  }

  const firstCenter = axis.origin + axis.spacing / 2;
  const lastCenter = axis.origin + (axis.count - 0.5) * axis.spacing;
  const firstCellEnd = axis.origin + axis.spacing;
  const lastCellStart = end - axis.spacing;
  const secondCenter = axis.origin + 1.5 * axis.spacing;
  const beforeLastCenter = axis.origin + (axis.count - 1.5) * axis.spacing;

  const edgesCollapsed = firstCellEnd === axis.origin || lastCellStart === end;
  const firstCenterOnEdge = firstCenter === axis.origin || firstCenter === firstCellEnd;
  const centersCollapsed =
    axis.count > 1 && (firstCenter === secondCenter || lastCenter === beforeLastCenter);

  if (edgesCollapsed || firstCenterOnEdge || centersCollapsed) {
    throw new Error('Vertical cell edges and centers must remain distinct at float64 precision.');
  }
}

/**
 * Finds regular cell geometry without moving stored heights.
 * Stored intervals must have equal sizes and meet at their edges.
 * A single center without bounds does not define a cell size.
 */
export function getRegularVerticalAxis(
  vertical: GridVerticalCoordinates,
): GridVerticalAxis | undefined {
  if (vertical.regular) {
    return vertical.regular;
  }

  if (vertical.layout !== 'axis') {
    return undefined;
  }

  const count = vertical.centers.length;
  const first = vertical.centers[0];
  const second = vertical.centers[1];
  const low = vertical.bounds?.[0];
  const high = vertical.bounds?.[1];
  const spacing =
    low !== undefined && high !== undefined
      ? high - low
      : second !== undefined && first !== undefined
        ? second - first
        : Number.NaN;
  const origin = low ?? (first === undefined ? Number.NaN : first - spacing / 2);
  const tolerance = Math.abs(spacing) * REGULAR_AXIS_RELATIVE_TOLERANCE;

  if (
    !Number.isFinite(origin) ||
    !Number.isFinite(spacing) ||
    spacing === 0 ||
    !vertical.centers.every(
      (center, index) => Math.abs(center - origin - (index + 0.5) * spacing) <= tolerance,
    )
  ) {
    return undefined;
  }

  if (
    vertical.bounds &&
    !vertical.bounds.every(
      (edge, index) => Math.abs(edge - origin - Math.ceil(index / 2) * spacing) <= tolerance,
    )
  ) {
    return undefined;
  }

  return { origin, spacing, count };
}

/**
 * Reads one vertical axis and converts its centers to meters with positive up.
 * Missing values are checked before scale and offset are applied.
 * Multidimensional heights must be read through bounded grid preparation.
 * Returned values own their buffer and do not change source chunks.
 * @throws If heights are missing or not finite or repeat or change direction.
 */
export async function readVerticalValues(
  coordinate: CoordinateMetadata,
  signal?: AbortSignal,
): Promise<Float64Array> {
  signal?.throwIfAborted();

  const { array, units } = coordinate;

  if (coordinate.role !== 'z' || array.shape.length !== 1 || !array.is('number') || !units) {
    throw new Error(
      'Expected a one-dimensional numeric vertical coordinate. Read per-column heights through bounded data preparation.',
    );
  }

  const scale = getVerticalScale(coordinate);
  const metadata = readValueMetadata(array);

  const { data } = await get(array, null, signal ? { signal } : {});

  signal?.throwIfAborted();

  const values = Float64Array.from(data, (value) => {
    if (isMissingValue(value, metadata)) {
      throw new Error(`Vertical coordinate ${array.path} contains missing values.`);
    }

    return decodeValue(value, metadata) * scale;
  });

  if (!values.length) {
    throw new Error(`Vertical coordinate ${array.path} has no values.`);
  }

  if (!areVerticalCentersMonotonic(values)) {
    throw new Error(`Vertical coordinates at ${array.path} must be finite and strictly monotonic.`);
  }

  return values;
}

/**
 * Checks that heights in each column strictly increase or strictly decrease.
 * Values store one Z plane at a time with XY columns changing fastest.
 * Use one column for a shared axis. Per-column heights can skip missing positions.
 */
export function areVerticalCentersMonotonic(
  values: Float64Array,
  columns = 1,
  allowMissing = false,
): boolean {
  if (columns < 1 || values.length % columns !== 0 || values.length === 0) {
    return false;
  }

  for (let column = 0; column < columns; column++) {
    let previous: number | undefined;
    let direction = 0;

    for (let index = column; index < values.length; index += columns) {
      const value = values[index];

      if (value === undefined || !Number.isFinite(value)) {
        if (allowMissing) {
          continue;
        }

        return false;
      }

      if (previous !== undefined) {
        const change = Math.sign(value - previous);

        if (change === 0 || (direction !== 0 && change !== direction)) {
          return false;
        }

        direction = change;
      }

      previous = value;
    }
  }

  return true;
}
