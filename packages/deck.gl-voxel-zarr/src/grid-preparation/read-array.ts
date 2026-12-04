import { apply, compose, invert, translation } from '@developmentseed/affine';
import { get, type NumberDataType, slice, type Array as ZarrArray } from 'zarrita';
import { type FieldMetadata, readDimensionNames } from '../arrays/array-interpretation.js';
import { getVerticalScale, readCoordinateMetadata } from '../arrays/coordinate-metadata.js';
import { decodeValue, readValueMetadata, type ValueMetadata } from '../arrays/value-decoding.js';
import { getGridDimensions, getGridLimits } from './grid-geometry.js';
import type {
  GridCoverageSource,
  GridRegion,
  PreparedGrid,
  PrepareGridOptions,
} from './grid-types.js';
import { getAxisCellBounds } from './vertical-coordinates.js';

// A helper read uses at most 4 MiB of selected values at a time. This leaves
// room for packed coverage and scalar arrays without changing storage chunks.
const MAX_COVERAGE_READ_BYTES = 4 * 1024 * 1024;

/** Shares a validated selection across scalar and helper array reads. */
export interface GridReadContext {
  readonly field: FieldMetadata;
  readonly options: PrepareGridOptions;
  readonly selection: Readonly<Record<number, number>>;
  readonly step: readonly [number, number, number];
  readonly signal: AbortSignal;
  /** Scores native column and row positions before enqueueing a storage chunk. */
  readonly priorityForChunk?: (column: number, row: number) => number;

  /** Reserves helper arrays against this preparation's shared byte budget. */
  readonly reserveBytes: (bytes: number) => void;
}

/**
 * Matches a helper array's dimensions to the scalar field by name.
 * An unnamed one-dimensional array represents the Z axis.
 */
export function getFieldDimensionIndices(
  field: FieldMetadata,
  array: ZarrArray<NumberDataType>,
): number[] {
  return readDimensionNames(array).map((name) => {
    let index = field.dimensions.findIndex((dimension) => name !== null && dimension.name === name);

    if (name === null && array.shape.length === 1) {
      index = field.dimensions.findIndex((dimension) => dimension.role === 'z');
    }

    if (index === -1) {
      throw new Error(`Array dimensions at ${array.path} do not match the field.`);
    }

    return index;
  });
}

/**
 * Reads a bounded selection with Zarrita. The returned function
 * applies value decoding without copying the data.
 */
export async function readGridArray(
  array: ZarrArray<NumberDataType>,
  fieldDimensionIndices: readonly number[],
  context: GridReadContext,
  values: ValueMetadata = readValueMetadata(array),
  plane?: number,
): Promise<(x: number, y: number, z: number) => number> {
  const { options, field, step, signal, selection } = context;
  const retained: Array<'x' | 'y' | 'z'> = [];
  const selectors = fieldDimensionIndices.map((dimension) => {
    const role = field.dimensions[dimension]?.role;

    if (role !== 'x' && role !== 'y' && role !== 'z') {
      const index = selection[dimension];

      if (index === undefined) {
        throw new Error('Every non-spatial dimension requires a selection.');
      }

      return index;
    }

    const axis = role === 'x' ? 0 : role === 'y' ? 1 : 2;
    const start = options.region.start[axis];

    if (role === 'z' && plane !== undefined) {
      return start + plane * step[2];
    }

    retained.push(role);

    return slice(start, options.region.end[axis], step[axis]);
  });

  signal.throwIfAborted();

  const chunk = await get(
    context.options.cache.wrapArray(array, {
      priority: context.priorityForChunk
        ? (coordinates) => {
            const center = (role: 'x' | 'y'): number => {
              const dimension = fieldDimensionIndices.findIndex(
                (index) => field.dimensions[index]?.role === role,
              );
              const axis = role === 'x' ? 0 : 1;

              if (dimension === -1) {
                return (options.region.start[axis] + options.region.end[axis] - 1) / 2;
              }

              const size = array.chunks[dimension] ?? 1;
              const start = Math.max(
                options.region.start[axis],
                (coordinates[dimension] ?? 0) * size,
              );
              const end = Math.min(
                options.region.end[axis],
                ((coordinates[dimension] ?? 0) + 1) * size,
              );

              return (start + end - 1) / 2;
            };

            return (
              (options.priority ?? 0) + (context.priorityForChunk?.(center('x'), center('y')) ?? 0)
            );
          }
        : (options.priority ?? 0),
    }),
    selectors,
    { signal },
  );

  signal.throwIfAborted();

  const strides = retained.map((role, index) => {
    const stride = chunk.stride[index];

    if (stride === undefined) {
      throw new Error(`Decoded ${role} stride is missing at ${array.path}.`);
    }

    return { role, stride };
  });

  // Resolve dimension order once. Native masks can contain millions of values
  // so finding their XYZ strides again for every sample adds unnecessary work.
  const xStride = strides.find(({ role }) => role === 'x')?.stride ?? 0;
  const yStride = strides.find(({ role }) => role === 'y')?.stride ?? 0;
  const zStride = strides.find(({ role }) => role === 'z')?.stride ?? 0;

  return (x, y, z) =>
    decodeValue(chunk.data[x * xStride + y * yStride + z * zStride] ?? Number.NaN, values);
}

type CoverageGrid = Pick<PreparedGrid, 'horizontal' | 'vertical' | 'dimensions'>;

interface CoverageSamples {
  valid(x: number, y: number, z: number): boolean;
  ground(x: number, y: number): number;
}

/**
 * Reads native validity and ground for the requested footprint and matches them
 * to the scalar grid. Coarser values keep the same measured gaps and ground heights.
 * Positions outside the helper arrays stay missing.
 */
export async function readNativeCoverage(
  coverage: GridCoverageSource,
  grid: CoverageGrid,
  context: GridReadContext,
  region?: GridRegion,
): Promise<{
  valid(x: number, y: number, z: number): boolean;
  ground(x: number, y: number): number;
  /** Physical ground meters at native column and row indices. */
  nativeGround?(x: number, y: number): number;
  nativeGrid?: CoverageGrid;
  /** Packed mask owned by this read. Callers may share it but must not change it. */
  nativeValidity?: Uint8Array;
  /** Reuses decoded coverage at other positions without another read. */
  sampleForGrid?: (grid: CoverageGrid) => CoverageSamples;
}> {
  if (coverage.horizontal.crs?.code !== grid.horizontal.crs?.code) {
    throw new Error('Coverage and scalar values must use the same CRS.');
  }

  if (coverage.validity && coverage.vertical.layout !== 'axis') {
    throw new Error('Coverage masks require a shared physical height axis.');
  }

  const transform = compose(invert(coverage.horizontal.affine), grid.horizontal.affine);
  const [width, height] = grid.dimensions;
  const sizes = getGridDimensions(coverage.field);
  const corners = [
    [-0.5, -0.5],
    [width - 0.5, -0.5],
    [-0.5, height - 0.5],
    [width - 0.5, height - 0.5],
  ].map(([x = 0, y = 0]) => apply(transform, x, y));
  const start: [number, number, number] = [0, 0, 0];
  const end: [number, number, number] = [...sizes];

  for (const axis of [0, 1] as const) {
    start[axis] = Math.max(0, Math.ceil(Math.min(...corners.map((point) => point[axis]))));
    end[axis] = Math.min(sizes[axis], Math.ceil(Math.max(...corners.map((point) => point[axis]))));
  }

  if (region) {
    if (
      ![...region.start, ...region.end].every(
        (value) => Number.isSafeInteger(value) && value >= 0,
      ) ||
      region.start.some((value, axis) => value >= (region.end[axis] ?? 0))
    ) {
      throw new Error('Native coverage bounds must be ordered nonnegative integer indices.');
    }

    for (const axis of [0, 1] as const) {
      start[axis] = Math.max(0, region.start[axis]);
      end[axis] = Math.min(sizes[axis], region.end[axis]);
    }
  }

  if (start[0] >= end[0] || start[1] >= end[1]) {
    return { valid: () => false, ground: () => Number.NaN };
  }

  const columns = (end[0] - start[0]) * (end[1] - start[1]);
  const sampleCount = columns * sizes[2];
  const maxBytes = getGridLimits(context.options).maxBytes;

  if (
    !Number.isSafeInteger(sampleCount) ||
    (coverage.validity ? Math.ceil(sampleCount / 8) : 0) +
      columns * Float32Array.BYTES_PER_ELEMENT >
      maxBytes
  ) {
    throw new Error('Native coverage exceeds the preparation byte budget. Select a smaller view.');
  }

  context.reserveBytes(
    (coverage.validity ? Math.ceil(sampleCount / 8) : 0) +
      (coverage.ground ? columns * Float64Array.BYTES_PER_ELEMENT : 0),
  );
  const packed = coverage.validity ? new Uint8Array(Math.ceil(sampleCount / 8)) : undefined;

  const nativeContext: GridReadContext = {
    ...context,
    field: coverage.field,
    selection: coverage.selection,
    ...(context.options.priorityForPosition && {
      priorityForChunk: (column: number, row: number) => {
        const point = apply(coverage.horizontal.affine, column, row);

        return context.options.priorityForPosition?.(point[0], point[1]) ?? 0;
      },
    }),
    step: [1, 1, 1],
    options: { ...context.options, cache: coverage.cache, region: { start, end } },
  };
  const dimensionsFor = (array: ZarrArray<NumberDataType>) => {
    const dimensions = getFieldDimensionIndices(coverage.field, array);

    if (
      dimensions.some(
        (dimension, index) => array.shape[index] !== coverage.field.dimensions[dimension]?.size,
      )
    ) {
      throw new Error(`Coverage shape at ${array.path} must match the native field dimensions.`);
    }

    return dimensions;
  };

  // Keep one temporary mask read below a quarter of this grid's budget so
  // packed flags and scalar arrays still fit. Reserve it before either helper starts.
  const temporaryBytes = Math.min(MAX_COVERAGE_READ_BYTES, Math.floor(maxBytes / 4));

  if (coverage.validity) {
    context.reserveBytes(temporaryBytes);
  }

  const readMask = async (): Promise<void> => {
    if (coverage.validity && packed) {
      const dimensions = dimensionsFor(coverage.validity);
      // Read small depth batches instead of one dense array for the whole mask.
      // Zarrita still reads the actual source chunks through the shared cache.
      const width = end[0] - start[0];
      const rows = end[1] - start[1];
      const bytesPerValue = Float64Array.BYTES_PER_ELEMENT;
      const batchRows = Math.max(
        1,
        Math.min(rows, Math.floor(temporaryBytes / (width * bytesPerValue))),
      );
      const batchDepth = Math.max(
        1,
        Math.floor(temporaryBytes / (width * batchRows * bytesPerValue)),
      );

      if (width * bytesPerValue > temporaryBytes) {
        throw new Error(
          'Native coverage is too wide for a bounded mask read. Select a smaller view.',
        );
      }

      for (let firstY = 0; firstY < rows; firstY += batchRows) {
        const lastY = Math.min(rows, firstY + batchRows);

        for (let firstZ = 0; firstZ < sizes[2]; firstZ += batchDepth) {
          context.signal.throwIfAborted();
          const lastZ = Math.min(sizes[2], firstZ + batchDepth);
          const sample = await readGridArray(coverage.validity, dimensions, {
            ...nativeContext,
            options: {
              ...nativeContext.options,
              region: {
                start: [start[0], start[1] + firstY, firstZ],
                end: [end[0], start[1] + lastY, lastZ],
              },
            },
          });

          for (let z = firstZ; z < lastZ; z++) {
            for (let y = firstY; y < lastY; y++) {
              for (let x = 0; x < width; x++) {
                const value = sample(x, y - firstY, z - firstZ);

                if (Number.isFinite(value) && value !== 0) {
                  const index = x + width * y + columns * z;
                  packed[index >> 3] = (packed[index >> 3] ?? 0) | (1 << (index & 7));
                }
              }
            }
          }

          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }
    }
  };

  const mask = packed
    ? (x: number, y: number, z: number): number => {
        const index = x + (end[0] - start[0]) * y + columns * z;

        return (packed[index >> 3] ?? 0) & (1 << (index & 7));
      }
    : undefined;
  const groundDimensions = coverage.ground && dimensionsFor(coverage.ground);

  if (
    groundDimensions &&
    (groundDimensions.length !== 2 ||
      !groundDimensions.every((dimension) =>
        ['x', 'y'].includes(coverage.field.dimensions[dimension]?.role ?? ''),
      ))
  ) {
    throw new Error('Ground elevation requires the native X and Y dimensions.');
  }

  const [, ground] = await Promise.all([
    readMask(),
    coverage.ground && groundDimensions
      ? readGridArray(coverage.ground, groundDimensions, nativeContext)
      : undefined,
  ]);
  const groundScale = coverage.ground
    ? getVerticalScale(readCoordinateMetadata(coverage.ground, { role: 'z' }))
    : 1;
  context.signal.throwIfAborted();
  const nativeVertical = coverage.vertical;
  const findNativeHeightIndex = (height: number): number => {
    const centers = nativeVertical.centers;
    const increasing = (centers.at(-1) ?? 0) >= (centers[0] ?? 0);
    let first = 0;
    let last = centers.length;

    while (first < last) {
      const middle = Math.floor((first + last) / 2);
      const center = centers[middle] ?? Number.NaN;

      if (increasing ? center < height : center > height) {
        first = middle + 1;
      } else {
        last = middle;
      }
    }

    for (const index of [first, first - 1]) {
      if (index < 0 || index >= centers.length) {
        continue;
      }

      const bounds = getAxisCellBounds(nativeVertical, index);

      if (height >= Math.min(...bounds) && height < Math.max(...bounds)) {
        return index;
      }
    }

    return -1;
  };
  const sampleForGrid = (grid: CoverageGrid): CoverageSamples => {
    const [width, height] = grid.dimensions;
    const outputPlaneSize = width * height;
    const transform = compose(invert(coverage.horizontal.affine), grid.horizontal.affine);
    const heightIndices =
      mask && grid.vertical.layout === 'axis'
        ? Int32Array.from(grid.vertical.centers, findNativeHeightIndex)
        : undefined;
    const nativePosition = (x: number, y: number): readonly [number, number] | undefined => {
      const point = apply(transform, x, y);
      const column = Math.floor(point[0] + 0.5);
      const row = Math.floor(point[1] + 0.5);

      return column >= start[0] && column < end[0] && row >= start[1] && row < end[1]
        ? [column - start[0], row - start[1]]
        : undefined;
    };

    return {
      valid(x, y, z) {
        const point = nativePosition(x, y);

        if (!point) {
          return false;
        }

        // Ground is an XY surface. It does not need a shared height axis or
        // change which physical heights are valid in the scalar grid.
        if (!mask) {
          return true;
        }

        const height =
          grid.vertical.centers[
            grid.vertical.layout === 'axis' ? z : x + width * y + outputPlaneSize * z
          ] ?? Number.NaN;
        const index = heightIndices?.[z] ?? findNativeHeightIndex(height);

        return index >= 0 && mask(point[0], point[1], index) !== 0;
      },
      ground(x, y) {
        const point = nativePosition(x, y);

        return point ? (ground?.(point[0], point[1], 0) ?? 0) * groundScale : Number.NaN;
      },
    };
  };

  return {
    ...(packed && {
      nativeGrid: {
        dimensions: [end[0] - start[0], end[1] - start[1], sizes[2]] as const,
        horizontal: {
          ...coverage.horizontal,
          affine: compose(coverage.horizontal.affine, translation(start[0], start[1])),
        },
        vertical: coverage.vertical,
      },
      nativeValidity: packed,
    }),
    nativeGround: (x, y) => (ground?.(x, y, 0) ?? 0) * groundScale,
    ...sampleForGrid(grid),
    sampleForGrid,
  };
}
