import { Matrix4 } from '@math.gl/core';
import type { Vector3, VoxelGeometry } from 'deck.gl-voxel';
import type { FieldMetadata } from '../arrays/array-interpretation.js';
import type { Axis } from '../arrays/coordinate-metadata.js';
import type { VoxelDebugChunk } from '../diagnostics.js';
import { getGridDimensions } from '../grid-preparation/grid-geometry.js';
import type {
  GridRegion,
  GridVerticalAxis,
  GridVerticalCoordinates,
} from '../grid-preparation/grid-types.js';
import { getAxisCellBounds } from '../grid-preparation/vertical-coordinates.js';
import {
  type getGridEdges,
  getGridElevationScale,
  MAX_MAP_LATITUDE,
  MAX_MAP_LONGITUDE,
  projectGridPoint,
} from '../renderer-inputs/map-coordinates.js';
import type { MercatorResamplingPlan } from '../renderer-inputs/mercator-resampling.js';

/**
 * Read chunks near the screen center first. Their distance score can become
 * very large near the camera so stop that score at 100. This only sets read
 * order. It is not a pixel distance or a limit of 100 chunks.
 */
const MAX_VISIBLE_READ_PRIORITY = 100;

/** Scores a clip-space point using the same center-first rule for scalar and helper chunks. */
export function getReadPriority(projected: ArrayLike<number>): number {
  const distance =
    Math.hypot(projected[0] ?? 0, projected[1] ?? 0) / (Math.abs(projected[3] ?? 0) || 1);

  return Math.min(MAX_VISIBLE_READ_PRIORITY, distance);
}

/** Source chunk selected for copying into a dense output grid. */
export interface GridChunkSelection {
  readonly key: string;
  readonly coordinates: readonly number[];
  readonly start: Vector3;
  readonly end: Vector3;
  readonly priority: number;
}

/** Source dimensions and output ranges used to select chunks without reading values. */
export type GridSelectionSource = {
  readonly dimensions: Vector3;
  readonly axes: readonly Axis[];
  readonly fixedDimensionIndices: Readonly<Record<number, number>>;
  readonly chunks: readonly number[];
  readonly spatialAxisIndices: Vector3;
  readonly chunkSize: Vector3;
  readonly outputColumnRanges: readonly (readonly [number, number])[];
  readonly outputRowRanges: readonly (readonly [number, number])[];
};

/** Maps the full normalized grid from 0..1 to camera clip coordinates from -1..1. */
export const FULL_GRID_TO_CLIP = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, -1, -1, -1, 1];

const XYZ = [0, 1, 2] as const;

/**
 * Skips a box only when all eight corners are outside the same camera boundary.
 * A box that crosses a boundary stays selected even when part of it is off screen.
 */
export function gridBoxVisible(min: Vector3, max: Vector3, matrix: readonly number[]): boolean {
  const transform = matrix instanceof Matrix4 ? matrix : new Matrix4(matrix);
  const corners: ArrayLike<number>[] = [];

  for (const x of [min[0], max[0]]) {
    for (const y of [min[1], max[1]]) {
      for (const z of [min[2], max[2]]) {
        corners.push(transform.transform([x, y, z, 1]));
      }
    }
  }

  return !XYZ.some((axis) =>
    [-1, 1].some((sign) => corners.every((point) => sign * (point[axis] ?? 0) > (point[3] ?? 0))),
  );
}

/** Finds the output range each source chunk can affect after resampling. */
export function getChunkOutputRanges(
  samples: MercatorResamplingPlan['columns'] | undefined,
  count: number,
  chunkSize: number,
): [number, number][] {
  const ranges: [number, number][] = Array.from(
    { length: Math.ceil(count / chunkSize) },
    (_, index) =>
      samples
        ? [1, 0]
        : [(index * chunkSize) / count, Math.min(count, (index + 1) * chunkSize) / count],
  );

  if (samples) {
    for (const [index, sample] of samples.entries()) {
      for (const neighbor of [0, 1] as const) {
        if ((neighbor === 0 && sample[2] === 1) || (neighbor === 1 && sample[2] === 0)) {
          continue;
        }

        const range = ranges[Math.floor(sample[neighbor] / chunkSize)];

        if (range) {
          range[0] = Math.min(range[0], index / count);
          range[1] = Math.max(range[1], (index + 1) / count);
        }
      }
    }
  }

  return ranges;
}

/**
 * Selects native chunks intersecting the camera and slice bounds. Visibility
 * includes one neighboring source cell so values near an edge can blend with
 * their neighbor. Storage still returns each complete compressed chunk.
 */
export function selectGridChunks(
  source: GridSelectionSource,
  frameIndex: number,
  matrix: readonly number[],
  clip: readonly number[],
  debug?: Omit<VoxelDebugChunk, 'status'>[],
): GridChunkSelection[] {
  const transform = new Matrix4(matrix);
  const {
    dimensions,
    axes,
    chunks,
    fixedDimensionIndices,
    spatialAxisIndices,
    chunkSize,
    outputColumnRanges,
    outputRowRanges,
  } = source;
  const [width, height, depth] = dimensions;
  const fixedCoordinates = axes.map((axis, dimension) =>
    axis === 'time' ? frameIndex : axis === null ? (fixedDimensionIndices[dimension] ?? 0) : 0,
  );
  const result: GridChunkSelection[] = [];

  if (XYZ.some((axis) => clip[axis] === clip[axis + 3])) {
    return result;
  }

  for (let z = 0; z < depth; z += chunkSize[2]) {
    for (let y = 0; y < height; y += chunkSize[1]) {
      for (let x = 0; x < width; x += chunkSize[0]) {
        const start: Vector3 = [x, y, z];
        const end: Vector3 = [
          Math.min(width, x + chunkSize[0]),
          Math.min(height, y + chunkSize[1]),
          Math.min(depth, z + chunkSize[2]),
        ];
        const columnRange = outputColumnRanges[Math.floor(x / chunkSize[0])];
        const rowRange = outputRowRanges[Math.floor(y / chunkSize[1])];

        if (!columnRange || !rowRange) {
          throw new Error('Chunk geometry does not match the volume.');
        }

        if (columnRange[0] >= columnRange[1] || rowRange[0] >= rowRange[1]) {
          continue;
        }

        const min: Vector3 = [
          columnRange[0] - 1 / width,
          rowRange[0] - 1 / height,
          (z - 1) / depth,
        ];
        const max: Vector3 = [
          columnRange[1] + 1 / width,
          rowRange[1] + 1 / height,
          (end[2] + 1) / depth,
        ];
        const selected =
          !XYZ.some((axis) => max[axis] < (clip[axis] ?? 0) || min[axis] > (clip[axis + 3] ?? 1)) &&
          gridBoxVisible(min, max, transform);

        if (!selected && !debug) {
          continue;
        }

        const chunkCoordinates = fixedCoordinates.map((value, dimension) =>
          Math.floor(value / (chunks[dimension] ?? 1)),
        );

        for (const position of XYZ) {
          chunkCoordinates[spatialAxisIndices[position]] = Math.floor(
            start[position] / chunkSize[position],
          );
        }

        const center: Vector3 = [
          (min[0] + max[0]) / 2,
          (min[1] + max[1]) / 2,
          (min[2] + max[2]) / 2,
        ];
        const projected = transform.transform([...center, 1]);
        const key = chunkCoordinates.join(',');
        const priority = getReadPriority(projected);

        debug?.push({
          id: key,
          min: [columnRange[0], rowRange[0], z / depth],
          max: [columnRange[1], rowRange[1], end[2] / depth],
          selected,
          priority,
        });

        if (selected) {
          result.push({ key, coordinates: chunkCoordinates, start, end, priority });
        }
      }
    }
  }

  return result.sort((left, right) => left.priority - right.priority);
}

/**
 * Describes native chunks touched by a sampled region within the full map extent.
 * Bounds are fractions of geometry before display transforms such as exaggeration.
 * @param elevationMode - Uses a fixed height scale for volumes or a scale per latitude for cells.
 */
export function describeGridRegionChunks(
  field: FieldMetadata,
  region: GridRegion,
  selection: Readonly<Record<number, number>>,
  geometry: VoxelGeometry,
  edges: ReturnType<typeof getGridEdges>,
  vertical: GridVerticalCoordinates,
  verticalRegion: GridRegion,
  outputVertical: GridVerticalAxis,
  volumeToClip: readonly number[],
  elevationMode: 'uniform' | 'latitude' = 'uniform',
): Array<GridChunkSelection & { min: Vector3; max: Vector3 }> {
  const axes = field.dimensions.map((dimension) => dimension.role);
  const sizes = XYZ.map(
    (axis) => field.array.chunks[axes.indexOf((['x', 'y', 'z'] as const)[axis])] ?? 1,
  );
  const dimensions = getGridDimensions(field);
  const chunks = XYZ.map((axis) => {
    const indices = new Set<number>();
    const step = region.step?.[axis] ?? 1;

    for (let index = region.start[axis]; index < region.end[axis]; index += step) {
      indices.add(Math.floor(index / (sizes[axis] ?? 1)));
    }

    return [...indices];
  });
  const origin = geometry.origin ?? [0, 0, 0];
  const spacing = geometry.spacing ?? [1, 1, 1];
  const transform = new Matrix4(volumeToClip);
  const hasColumnHeights = field.coordinates.some(
    (coordinate) => coordinate.role === 'z' && coordinate.array.shape.length > 1,
  );
  const physicalEdge = (index: number): number => {
    const count = vertical.centers.length;
    const local = Math.max(
      0,
      Math.min(count, (index - verticalRegion.start[2]) / (verticalRegion.step?.[2] ?? 1)),
    );

    if (vertical.layout !== 'axis' || hasColumnHeights) {
      return outputVertical.origin + local * outputVertical.spacing;
    }

    // A lone height has no native cell edges. The explicit output axis supplies its display bounds.
    if (count === 1 && !vertical.bounds && !vertical.regular) {
      return outputVertical.origin + local * outputVertical.spacing * outputVertical.count;
    }

    const cell = Math.min(count - 1, Math.floor(local));
    const bounds = getAxisCellBounds(vertical, cell);

    return local === count ? bounds[1] : bounds[0];
  };
  const position = (x: number, y: number, z: number): Vector3 => {
    const sourceX = edges.x + x * edges.dx;
    const sourceY = edges.y + y * edges.dy;

    // A displayed cell extends on both sides of its sample position. At the
    // map edge its box may extend past the supported range even though the sample
    // is valid. Stop only the inspector outline at the map edge.
    const projected = projectGridPoint(
      edges.crs === 'EPSG:4326'
        ? Math.max(-MAX_MAP_LONGITUDE, Math.min(MAX_MAP_LONGITUDE, sourceX))
        : sourceX,
      edges.crs === 'EPSG:4326'
        ? Math.max(-MAX_MAP_LATITUDE, Math.min(MAX_MAP_LATITUDE, sourceY))
        : sourceY,
      edges.crs,
    );

    return [
      (projected[0] - origin[0]) / (spacing[0] * geometry.dimensions[0]),
      (projected[1] - origin[1]) / (spacing[1] * geometry.dimensions[1]),
      (physicalEdge(z) - outputVertical.origin) / (outputVertical.spacing * outputVertical.count),
    ];
  };
  const result: Array<GridChunkSelection & { min: Vector3; max: Vector3 }> = [];

  for (const z of chunks[2] ?? []) {
    for (const y of chunks[1] ?? []) {
      for (const x of chunks[0] ?? []) {
        const index = [x, y, z];
        const start: Vector3 = [x * (sizes[0] ?? 1), y * (sizes[1] ?? 1), z * (sizes[2] ?? 1)];
        const end: Vector3 = [
          Math.min(dimensions[0] ?? 1, start[0] + (sizes[0] ?? 1)),
          Math.min(dimensions[1] ?? 1, start[1] + (sizes[1] ?? 1)),
          Math.min(dimensions[2] ?? 1, start[2] + (sizes[2] ?? 1)),
        ];
        const firstSample = XYZ.map(
          (axis) =>
            region.start[axis] +
            Math.max(
              0,
              Math.ceil((start[axis] - region.start[axis]) / (region.step?.[axis] ?? 1)),
            ) *
              (region.step?.[axis] ?? 1),
        );
        const lastSample = XYZ.map(
          (axis) =>
            region.start[axis] +
            Math.floor(
              (Math.min(end[axis], region.end[axis]) - 1 - region.start[axis]) /
                (region.step?.[axis] ?? 1),
            ) *
              (region.step?.[axis] ?? 1),
        );
        // Draw the area covered by the selected samples. Showing the full
        // source chunk could suggest that we prepared more detail than we did.
        const first = position(
          (firstSample[0] ?? 0) + 0.5 - (region.step?.[0] ?? 1) / 2,
          (firstSample[1] ?? 0) + 0.5 - (region.step?.[1] ?? 1) / 2,
          start[2],
        );
        const last = position(
          (lastSample[0] ?? 0) + 0.5 + (region.step?.[0] ?? 1) / 2,
          (lastSample[1] ?? 0) + 0.5 + (region.step?.[1] ?? 1) / 2,
          end[2],
        );
        const rowStart = edges.y + ((firstSample[1] ?? 0) + 0.5) * edges.dy;
        const rowEnd = edges.y + ((lastSample[1] ?? 0) + 0.5) * edges.dy;
        // Mercator's meter scale is smallest at the equator. Include latitude
        // zero when a row span crosses it so the inspector encloses both the
        // smallest and largest exaggerated cell heights in that span.
        const rows = rowStart * rowEnd < 0 ? [rowStart, 0, rowEnd] : [rowStart, rowEnd];
        const scales =
          elevationMode === 'latitude'
            ? rows.map((row) => getGridElevationScale(edges.x, row, edges.crs))
            : [spacing[2] / outputVertical.spacing];
        const heights = [physicalEdge(start[2]), physicalEdge(end[2])].flatMap((height) =>
          scales.map(
            (scale) => (height * scale - origin[2]) / (spacing[2] * geometry.dimensions[2]),
          ),
        );
        const min: Vector3 = [
          Math.min(first[0], last[0]),
          Math.min(first[1], last[1]),
          Math.min(...heights),
        ];
        const max: Vector3 = [
          Math.max(first[0], last[0]),
          Math.max(first[1], last[1]),
          Math.max(...heights),
        ];
        const coordinates = axes.map((role, dimension) => {
          const axis = role === 'x' ? 0 : role === 'y' ? 1 : role === 'z' ? 2 : undefined;

          return axis === undefined
            ? Math.floor((selection[dimension] ?? 0) / (field.array.chunks[dimension] ?? 1))
            : (index[axis] ?? 0);
        });
        const center = transform.transform([
          (min[0] + max[0]) / 2,
          (min[1] + max[1]) / 2,
          (min[2] + max[2]) / 2,
          1,
        ]);
        const priority = getReadPriority(center);

        result.push({
          key: `${field.array.path}:${coordinates.join(',')}`,
          coordinates,
          start,
          end,
          min,
          max,
          priority,
        });
      }
    }
  }

  return result;
}
