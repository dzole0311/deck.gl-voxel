import { Matrix4 } from '@math.gl/core';
import type { Vector3, VoxelGeometry } from 'deck.gl-voxel';
import type { GridRegion } from '../grid-preparation/grid-types.js';
import { projectGridPoint, unprojectGridPoint } from '../renderer-inputs/map-coordinates.js';
import { type GridViewLevel, selectGridView, visibleGridBounds } from './select-grid-view.js';
import { getReadPriority } from './visible-chunks.js';

// Use at most 128 native columns per display region to keep work incremental.
// This is a tuning choice and does not depend on the remote chunk layout.
const MAX_REGION_WIDTH = 128;

// Limit both planning and retained region records for one field. Empty regions
// use little memory but visiting many of them must not grow bookkeeping forever.
export const MAX_CELL_REGIONS = 4096;

/** A stable native footprint and the scalar resolution currently needed inside it. */
export interface CellRegionSelection {
  readonly id: string;
  /** Footprint in the finest grid. This stays fixed when scalar resolution changes. */
  readonly nativeRegion: GridRegion;
  /** Scalar indices and sampling step in the selected resolution array. */
  readonly region: GridRegion;
  /** Index in the source levels ordered from finest to coarsest. */
  readonly levelIndex: number;
  /** Bounds from zero to one within the full navigation geometry. */
  readonly min: Vector3;
  readonly max: Vector3;
  readonly priority: number;
}

/**
 * Splits visible native coverage into independently prepared XY regions.
 * Uses the existing adaptive planner for each region's scalar resolution.
 * IDs depend on native bounds so refinement can replace one region without
 * removing its neighbors. These regions are not new chunks in the remote store.
 */
export function selectCellRegions(options: {
  readonly levels: readonly GridViewLevel[];
  readonly geometry: VoxelGeometry;
  readonly volumeToClip: readonly number[];
  readonly viewportSize: readonly [number, number];
  readonly domain: GridRegion;
  readonly maxCells: number;
  readonly maxBytes: number;
  readonly previous?: ReadonlyMap<string, CellRegionSelection>;
}): CellRegionSelection[] {
  const visible = visibleGridBounds(options.volumeToClip);
  const nativeLevel = options.levels[0];

  if (!visible || !nativeLevel) {
    return [];
  }

  const origin = options.geometry.origin ?? [0, 0, 0];
  const spacing = options.geometry.spacing ?? [1, 1, 1];
  const span: Vector3 = [
    spacing[0] * options.geometry.dimensions[0],
    spacing[1] * options.geometry.dimensions[1],
    spacing[2] * options.geometry.dimensions[2],
  ];
  const sourceFirst = unprojectGridPoint(origin[0], origin[1], nativeLevel.edges.crs);
  const sourceLast = unprojectGridPoint(
    origin[0] + span[0],
    origin[1] + span[1],
    nativeLevel.edges.crs,
  );
  const visibleFirst = unprojectGridPoint(
    origin[0] + visible[0] * span[0],
    origin[1] + visible[1] * span[1],
    nativeLevel.edges.crs,
  );
  const visibleLast = unprojectGridPoint(
    origin[0] + visible[3] * span[0],
    origin[1] + visible[4] * span[1],
    nativeLevel.edges.crs,
  );
  const depth = options.domain.end[2] - options.domain.start[2];
  // The mask uses one bit per native cell and ground uses one float per XY
  // position. Leave most of the byte budget for scalar arrays and temporary reads.
  // The adaptive planner applies maxCells to scalar samples separately.
  const bytesPerColumn = depth / 8 + Float32Array.BYTES_PER_ELEMENT;
  let regionSize = MAX_REGION_WIDTH;

  while (regionSize > 1 && regionSize * regionSize * bytesPerColumn > options.maxBytes / 4) {
    regionSize /= 2;
  }

  const indexBounds = (axis: 0 | 1): readonly [number, number] => {
    const edge = axis === 0 ? nativeLevel.edges.x : nativeLevel.edges.y;
    const step = axis === 0 ? nativeLevel.edges.dx : nativeLevel.edges.dy;
    const sourceIndices = [sourceFirst[axis], sourceLast[axis]].map(
      (value) => (value - edge) / step,
    );
    const visibleIndices = [visibleFirst[axis], visibleLast[axis]].map(
      (value) => (value - edge) / step,
    );

    return [
      Math.max(
        0,
        Math.floor(Math.min(...sourceIndices)),
        Math.floor(Math.min(...visibleIndices) / regionSize) * regionSize,
      ),
      Math.min(
        nativeLevel.dimensions[axis],
        Math.ceil(Math.max(...sourceIndices)),
        Math.ceil(Math.max(...visibleIndices) / regionSize) * regionSize,
      ),
    ];
  };
  const xLimits = indexBounds(0);
  const yLimits = indexBounds(1);

  if (
    Math.ceil((xLimits[1] - xLimits[0]) / regionSize) *
      Math.ceil((yLimits[1] - yLimits[0]) / regionSize) >
    MAX_CELL_REGIONS
  ) {
    throw new Error(
      'The visible native field needs too many cell regions. Limit the source region.',
    );
  }

  const selections: CellRegionSelection[] = [];
  const camera = new Matrix4(options.volumeToClip);

  for (let y = yLimits[0]; y < yLimits[1]; y += regionSize) {
    for (let x = xLimits[0]; x < xLimits[1]; x += regionSize) {
      const endX = Math.min(x + regionSize, xLimits[1]);
      const endY = Math.min(y + regionSize, yLimits[1]);
      const firstCorner = projectGridPoint(
        nativeLevel.edges.x + x * nativeLevel.edges.dx,
        nativeLevel.edges.y + y * nativeLevel.edges.dy,
        nativeLevel.edges.crs,
      );
      const lastCorner = projectGridPoint(
        nativeLevel.edges.x + endX * nativeLevel.edges.dx,
        nativeLevel.edges.y + endY * nativeLevel.edges.dy,
        nativeLevel.edges.crs,
      );
      const offset: Vector3 = [
        (firstCorner[0] - origin[0]) / span[0],
        (firstCorner[1] - origin[1]) / span[1],
        0,
      ];
      const size: Vector3 = [
        (lastCorner[0] - firstCorner[0]) / span[0],
        (lastCorner[1] - firstCorner[1]) / span[1],
        1,
      ];
      const matrix = camera.clone().translate(offset).scale(size);
      const id = `${x},${y},${endX},${endY}`;
      const previous = options.previous?.get(id);
      const selected = selectGridView({
        levels: options.levels,
        geometry: {
          dimensions: [endX - x, endY - y, options.geometry.dimensions[2]],
          origin: [firstCorner[0], firstCorner[1], origin[2]],
          spacing: [
            (lastCorner[0] - firstCorner[0]) / (endX - x),
            (lastCorner[1] - firstCorner[1]) / (endY - y),
            spacing[2],
          ],
        },
        volumeToClip: matrix,
        viewportSize: options.viewportSize,
        verticalRegion: options.domain,
        outputDepth: depth,
        wholeRegion: true,
        maxCells: options.maxCells,
        maxBytes: options.maxBytes,
        ...(previous && {
          previousLevelIndex: previous.levelIndex,
          previousStride: previous.region.step?.[0] ?? 1,
        }),
      });

      if (selected) {
        selections.push({
          ...selected,
          id,
          nativeRegion: {
            start: [x, y, options.domain.start[2]],
            end: [endX, endY, options.domain.end[2]],
          },
          min: offset,
          max: [offset[0] + size[0], offset[1] + size[1], 1],
          priority: getReadPriority(
            camera.transform([offset[0] + size[0] / 2, offset[1] + size[1] / 2, 0.5, 1]),
          ),
        });
      }
    }
  }

  return selections.sort((a, b) => a.priority - b.priority);
}
