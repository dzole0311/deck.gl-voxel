/**
 * @file Chooses stored resolutions and native read bounds for a camera view.
 *
 * The planner keeps output grids small enough to prepare and useful at the
 * current screen size. It uses stored overview levels when available and otherwise
 * selects source samples with a larger index step. That step reduces output work
 * but does not create an overview or divide compressed source chunks.
 */

import { Matrix4 } from '@math.gl/core';
import { lngLatToWorld } from '@math.gl/web-mercator';
import type { NormalizedClipBounds, Vector3, VoxelGeometry } from 'deck.gl-voxel';
import type { GridRegion } from '../grid-preparation/grid-types.js';
import {
  extendToSourceBounds,
  type GridBounds,
  type getGridEdges,
  projectGridPoint,
  unprojectGridPoint,
} from '../renderer-inputs/map-coordinates.js';

/**
 * Describes one flat side of the grid or camera view. The first three values
 * describe its direction and the last value places it. A point is inside when
 * normalX * x + normalY * y + normalZ * z + offset is zero or greater.
 */
type Plane = readonly [normalX: number, normalY: number, normalZ: number, offset: number];

const dot = (plane: Plane, point: Vector3): number =>
  plane[0] * point[0] + plane[1] * point[1] + plane[2] * point[2];
const cross = (a: Plane, b: Plane): Vector3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

/**
 * Aim for roughly one prepared cell per two CSS pixels. This is a display-quality
 * choice that avoids preparing values too small to distinguish at the current zoom.
 * It does not change the resolution stored in Zarr.
 */
const TARGET_CELL_PIXELS = 2;

/**
 * Keep the previous resolution while its cells span 1.25 to 3 CSS pixels. This
 * wider band around the target prevents small camera changes from repeatedly
 * switching between resolutions. These thresholds are tuning choices.
 */
const MIN_CELL_PIXELS = 1.25;
const MAX_CELL_PIXELS = 3;

/**
 * Read an extra 10 percent of the visible width and height on each side so small
 * pans have nearby samples ready. Padding is clipped to the configured source extent.
 */
const VIEW_PADDING_FRACTION = 0.1;

/**
 * Keep 20 percent of the sample budget free before reducing the sampling step.
 * This avoids switching back and forth when a small camera move makes the output
 * just above or below its size limit.
 */
const REFINEMENT_BUDGET_FRACTION = 0.8;

/**
 * A calculated array position can be 9.999999999 instead of 10. Allow a difference
 * of 0.000001 cell when rounding read limits so the edge sample is not lost.
 */
const INDEX_ROUNDING_TOLERANCE = 1e-6;

/**
 * Rough planning allowance for values and readiness plus coordinates and temporary
 * copies. This is a sizing estimate rather than an exact allocation count. Grid
 * preparation checks the actual array budgets before allocating them.
 */
const ESTIMATED_BYTES_PER_SAMPLE = 32;

// Skip the calculation when three sides point almost the same way. Dividing
// by the resulting very small number would produce an unreliable corner position.
// This checks the calculation itself and is not a distance in meters.
const PLANE_INTERSECTION_TOLERANCE = 1e-12;

// Here 0 is the start of an axis and 1 is its end. Keep a point that is only
// 0.00000001 outside that range because of rounding.
const GRID_BOUNDARY_TOLERANCE = 1e-8;

// A cell seen exactly from its side may have zero screen width. Use a tiny
// positive size in the step calculation so division by zero cannot produce Infinity.
const MIN_PROJECTED_CELL_PIXELS = 1e-8;

// Aligning both map edges can add one sample at each end of an output axis.
const MAP_ALIGNMENT_PADDING = 2;

/**
 * Finds the part of the grid inside the camera view. Returned positions use 0
 * for the start of each grid axis and 1 for its end. This also works when the
 * camera is inside the data. Returns undefined when no part of the grid is visible.
 * @param matrix - Converts grid positions into the coordinates used by the camera.
 * @param clip - Optional slice limits as fractions of the full grid.
 */
export function visibleGridBounds(
  matrix: readonly number[],
  clip: NormalizedClipBounds = [0, 0, 0, 1, 1, 1],
): NormalizedClipBounds | undefined {
  if (matrix.length !== 16 || !matrix.every(Number.isFinite)) {
    throw new Error('volumeToClip must contain sixteen finite values.');
  }

  if (
    clip.length !== 6 ||
    !clip.every((value) => Number.isFinite(value) && value >= 0 && value <= 1) ||
    [0, 1, 2].some((axis) => (clip[axis] ?? 0) > (clip[axis + 3] ?? 1))
  ) {
    throw new Error('View clipBounds must be ordered normalized bounds.');
  }

  if (new Matrix4(matrix).determinant() === 0) {
    return undefined;
  }

  // Both the grid and camera view have six sides. Find where their sides meet
  // to get the visible box. Checking only grid corners would miss a camera inside it.
  const planes: Plane[] = [
    [1, 0, 0, -clip[0]],
    [-1, 0, 0, clip[3]],
    [0, 1, 0, -clip[1]],
    [0, -1, 0, clip[4]],
    [0, 0, 1, -clip[2]],
    [0, 0, -1, clip[5]],
  ];

  // Matrix4 stores four numbers per column. Its fourth row is W which records
  // the camera's depth scaling. Adding and subtracting each XYZ row from that
  // row gives the camera's left/right and top/bottom and near/far sides.
  for (const axis of [0, 1, 2]) {
    for (const sign of [-1, 1]) {
      const p = [0, 1, 2, 3].map(
        (column) => (matrix[column * 4 + 3] ?? 0) + sign * (matrix[column * 4 + axis] ?? 0),
      );
      const length = Math.hypot(p[0] ?? 0, p[1] ?? 0, p[2] ?? 0);

      if (length > 0) {
        planes.push([
          (p[0] ?? 0) / length,
          (p[1] ?? 0) / length,
          (p[2] ?? 0) / length,
          (p[3] ?? 0) / length,
        ]);
      }
    }
  }

  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity;

  for (let i = 0; i < planes.length; i++) {
    for (let j = i + 1; j < planes.length; j++) {
      for (let k = j + 1; k < planes.length; k++) {
        const a = planes[i],
          b = planes[j],
          c = planes[k];

        if (!a || !b || !c) {
          continue;
        }

        const bc = cross(b, c),
          ca = cross(c, a),
          ab = cross(a, b),
          determinant = dot(a, bc);

        if (Math.abs(determinant) < PLANE_INTERSECTION_TOLERANCE) {
          continue;
        }

        // Each group of three sides can meet at a corner. Calculate that point
        // and keep it only if it is also inside every other side of the visible box.
        const component = (axis: 0 | 1 | 2) =>
          (-bc[axis] * a[3] - ca[axis] * b[3] - ab[axis] * c[3]) / determinant;
        const point: Vector3 = [component(0), component(1), component(2)];

        if (
          !point.every(Number.isFinite) ||
          planes.some((p) => dot(p, point) + p[3] < -GRID_BOUNDARY_TOLERANCE)
        ) {
          continue;
        }

        minX = Math.min(minX, point[0]);
        minY = Math.min(minY, point[1]);
        maxX = Math.max(maxX, point[0]);
        maxY = Math.max(maxY, point[1]);
        minZ = Math.min(minZ, point[2]);
        maxZ = Math.max(maxZ, point[2]);
      }
    }
  }

  return minX < maxX && minY < maxY && minZ < maxZ
    ? [
        Math.max(0, minX),
        Math.max(0, minY),
        Math.max(0, minZ),
        Math.min(1, maxX),
        Math.min(1, maxY),
        Math.min(1, maxZ),
      ]
    : undefined;
}

/** Native XY placement for one stored resolution. The levels array is ordered from finest to coarsest. */
export interface GridViewLevel {
  readonly dimensions: Vector3;
  readonly edges: ReturnType<typeof getGridEdges>;
}

/** Stored resolution and source indices needed for one camera view. */
export interface GridViewSelection {
  readonly levelIndex: number;
  readonly region: GridRegion;
}

/** Chooses a resolution by cell size in screen pixels. Keeps the previous level near a transition. */
export function selectResolution(pixelSizes: readonly number[], previous?: number): number {
  const previousSize = previous === undefined ? undefined : pixelSizes[previous];

  if (
    previous !== undefined &&
    previousSize !== undefined &&
    previousSize >= MIN_CELL_PIXELS &&
    previousSize <= MAX_CELL_PIXELS
  ) {
    return previous;
  }

  for (let index = pixelSizes.length - 1; index >= 0; index--) {
    if ((pixelSizes[index] ?? Infinity) <= TARGET_CELL_PIXELS) {
      return index;
    }
  }

  return 0;
}

/** Camera placement and allocation limits used to choose a source region. */
interface GridViewSelectionOptions {
  readonly levels: readonly GridViewLevel[];
  readonly geometry: VoxelGeometry;
  readonly volumeToClip: readonly number[];
  readonly viewportSize: readonly [number, number];
  readonly clipBounds?: NormalizedClipBounds;
  readonly verticalRegion: GridRegion;
  readonly outputDepth: number;
  readonly maxCells: number;
  readonly maxBytes: number;

  /** Last completed level index used to avoid switching near a resolution threshold. */
  readonly previousLevelIndex?: number;

  /** Prepare the complete geometry footprint so native cell regions survive small pans. */
  readonly wholeRegion?: boolean;

  /** Last completed horizontal source-index step. */
  readonly previousStride?: number;

  /** Restricts this plan to one stored resolution. Used for the initial coarse preview. */
  readonly fixedLevelIndex?: number;
}

/**
 * Plans a camera read within source bounds and preparation budgets.
 * Heights keep their configured physical sampling. Only horizontal resolution changes.
 * A larger source-index step reduces output samples without creating stored overviews.
 */
export function selectGridView(options: GridViewSelectionOptions): GridViewSelection | undefined {
  const { geometry, viewportSize, levels } = options;

  if (
    viewportSize.length !== 2 ||
    !viewportSize.every((size) => Number.isFinite(size) && size > 0)
  ) {
    throw new Error('viewportSize must contain two positive finite pixel counts.');
  }

  const visible = visibleGridBounds(options.volumeToClip, options.clipBounds);

  if (!visible) {
    return undefined;
  }

  const origin = geometry.origin ?? [0, 0, 0];
  const spacing = geometry.spacing ?? [1, 1, 1];
  const spans: Vector3 = [
    spacing[0] * geometry.dimensions[0],
    spacing[1] * geometry.dimensions[1],
    spacing[2] * geometry.dimensions[2],
  ];
  const pixelSizes = getProjectedCellSizes(options, visible, origin, spans);
  const first = unprojectGridPoint(origin[0], origin[1], levels[0]?.edges.crs);
  const last = unprojectGridPoint(origin[0] + spans[0], origin[1] + spans[1], levels[0]?.edges.crs);
  const padding = VIEW_PADDING_FRACTION;
  const visibleFirst = unprojectGridPoint(
    origin[0] + Math.max(0, visible[0] - (visible[3] - visible[0]) * padding) * spans[0],
    origin[1] + Math.max(0, visible[1] - (visible[4] - visible[1]) * padding) * spans[1],
    levels[0]?.edges.crs,
  );
  const visibleLast = unprojectGridPoint(
    origin[0] + Math.min(1, visible[3] + (visible[3] - visible[0]) * padding) * spans[0],
    origin[1] + Math.min(1, visible[4] + (visible[4] - visible[1]) * padding) * spans[1],
    levels[0]?.edges.crs,
  );
  let levelIndex =
    options.fixedLevelIndex ?? selectResolution(pixelSizes, options.previousLevelIndex);
  const horizontalBudget = getHorizontalSampleBudget(options);

  resolution: for (;;) {
    const level = levels[levelIndex];

    if (!level) {
      throw new Error('The field has no selected resolution.');
    }

    // Prefer powers of two for gradual refinement instead of choosing a new
    // sampling step at every zoom tick. The source extent can cap this step below.
    let stride = Math.max(
      1,
      2 **
        Math.floor(
          Math.log2(
            TARGET_CELL_PIXELS /
              Math.max(pixelSizes[levelIndex] ?? TARGET_CELL_PIXELS, MIN_PROJECTED_CELL_PIXELS),
          ),
        ),
    );

    const previousPixels = (pixelSizes[levelIndex] ?? 0) * (options.previousStride ?? 1);

    if (
      options.previousLevelIndex === levelIndex &&
      previousPixels >= MIN_CELL_PIXELS &&
      previousPixels <= MAX_CELL_PIXELS
    ) {
      stride = Math.max(stride, options.previousStride ?? 1);
    }

    const available = Math.min(
      Math.abs((last[0] - first[0]) / level.edges.dx),
      Math.abs((last[1] - first[1]) / level.edges.dy),
    );
    // A larger sampling step gives each selected value a wider box around it.
    // Limit the step so at least one such box fits inside both source axes.
    // The odd limit keeps its center on a whole array index.
    const maxStride = Math.max(1, 2 * Math.floor((available - 1) / 2) + 1);

    stride = Math.min(stride, maxStride);

    for (;;) {
      const region = getReadRegion(
        level,
        stride,
        first,
        last,
        options.wholeRegion ? first : visibleFirst,
        options.wholeRegion ? last : visibleLast,
        options.verticalRegion,
      );

      if (!region) {
        if (options.fixedLevelIndex !== undefined || levelIndex === 0) {
          return undefined;
        }

        levelIndex--;
        continue resolution;
      }

      const sourceBounds: GridBounds = [
        Math.min(first[0], last[0]),
        Math.min(first[1], last[1]),
        Math.max(first[0], last[0]),
        Math.max(first[1], last[1]),
      ];
      const count = getProjectedSampleCount(level, region, sourceBounds);

      if (count <= horizontalBudget) {
        if (
          count > horizontalBudget * REFINEMENT_BUDGET_FRACTION &&
          options.previousLevelIndex === levelIndex &&
          (options.previousStride ?? 1) > stride
        ) {
          stride = options.previousStride ?? stride;
          continue;
        }

        return {
          levelIndex,
          region,
        };
      }

      if (options.fixedLevelIndex === undefined && levelIndex < levels.length - 1) {
        levelIndex++;
        break;
      }

      if (stride >= maxStride) {
        throw new Error(
          'The preparation budget is too small for this view and its vertical sampling.',
        );
      }

      stride = Math.min(stride * 2, maxStride);
    }
  }
}

/**
 * Estimates how large a cell looks on screen at the ends and middle of the view.
 * Both measured points stay inside the source grid even when one cell covers the
 * whole world. These checks guide detail selection but do not measure every cell.
 */
function getProjectedCellSizes(
  options: GridViewSelectionOptions,
  visible: NormalizedClipBounds,
  origin: Vector3,
  spans: Vector3,
): number[] {
  const matrix = new Matrix4(options.volumeToClip);
  const screenPoint = (point: Vector3): readonly [number, number] | undefined => {
    // The camera returns X/Y/Z plus W which describes depth scaling. Divide
    // by W to get screen positions from -1 to 1. Multiplying their distance
    // by half the viewport width or height converts it to CSS pixels.
    const clip = matrix.transform([...point, 1]);
    const w = clip[3] ?? 0;

    return w > 0
      ? [
          (((clip[0] ?? 0) / w) * options.viewportSize[0]) / 2,
          (((clip[1] ?? 0) / w) * options.viewportSize[1]) / 2,
        ]
      : undefined;
  };

  // Check the ends and midpoint of each visible axis because perspective and
  // latitude can change a cell's screen size across the grid. Use the largest
  // measured size so an edge does not become much coarser than the center.
  return options.levels.map(({ edges, dimensions }) => {
    let pixels = 0;

    for (const x of [visible[0], (visible[0] + visible[3]) / 2, visible[3]]) {
      for (const y of [visible[1], (visible[1] + visible[4]) / 2, visible[4]]) {
        const source = unprojectGridPoint(
          origin[0] + x * spans[0],
          origin[1] + y * spans[1],
          edges.crs,
        );
        const endpoints = [
          getCellSpan(source[0], edges.x, edges.dx, dimensions[0]),
          getCellSpan(source[1], edges.y, edges.dy, dimensions[1]),
        ] as const;

        for (const axis of [0, 1] as const) {
          const points = endpoints[axis].map((value) =>
            projectGridPoint(
              axis === 0 ? value : (endpoints[0][0] + endpoints[0][1]) / 2,
              axis === 1 ? value : (endpoints[1][0] + endpoints[1][1]) / 2,
              edges.crs,
            ),
          );

          for (const z of [visible[2], (visible[2] + visible[5]) / 2, visible[5]]) {
            const first = points[0];
            const last = points[1];

            if (!first || !last) {
              continue;
            }

            const startPixel = screenPoint([
              (first[0] - origin[0]) / spans[0],
              (first[1] - origin[1]) / spans[1],
              z,
            ]);
            const endPixel = screenPoint([
              (last[0] - origin[0]) / spans[0],
              (last[1] - origin[1]) / spans[1],
              z,
            ]);

            if (startPixel && endPixel) {
              pixels = Math.max(
                pixels,
                Math.hypot(endPixel[0] - startPixel[0], endPixel[1] - startPixel[1]),
              );
            }
          }
        }
      }
    }

    return pixels;
  });
}

function getCellSpan(position: number, edge: number, spacing: number, count: number) {
  const end = edge + spacing * count;
  const low = Math.min(edge, end);
  const high = Math.max(edge, end);
  const size = Math.abs(spacing);
  const start = Math.max(low, Math.min(high - size, position - size / 2));

  return [start, Math.min(high, start + size)] as const;
}

function getHorizontalSampleBudget(options: GridViewSelectionOptions): number {
  const { verticalRegion } = options;
  const sourceDepth = Math.ceil(
    (verticalRegion.end[2] - verticalRegion.start[2]) / (verticalRegion.step?.[2] ?? 1),
  );
  const depth = Math.max(sourceDepth, options.outputDepth);
  const budget = Math.floor(
    Math.min(options.maxCells, options.maxBytes / ESTIMATED_BYTES_PER_SAMPLE) / depth,
  );

  if (budget < 1) {
    throw new Error('The configured vertical sampling exceeds the preparation budget.');
  }

  return budget;
}

/** Aligns each read to the same source indices so sample positions stay fixed during camera movement. */
function getReadRegion(
  level: GridViewLevel,
  stride: number,
  sourceStart: readonly [number, number],
  sourceEnd: readonly [number, number],
  viewStart: readonly [number, number],
  viewEnd: readonly [number, number],
  verticalRegion: GridRegion,
): GridRegion | undefined {
  const start: [number, number, number] = [0, 0, verticalRegion.start[2]];
  const end: [number, number, number] = [0, 0, verticalRegion.end[2]];

  for (const axis of [0, 1] as const) {
    const edge = axis === 0 ? level.edges.x : level.edges.y;
    const size = axis === 0 ? level.edges.dx : level.edges.dy;
    const domain = [(sourceStart[axis] - edge) / size, (sourceEnd[axis] - edge) / size];
    const window = [(viewStart[axis] - edge) / size, (viewEnd[axis] - edge) / size];
    // Array index 0 has its center at 0.5 because the outside edge starts at 0.
    // Keep the selected center fixed when its box grows with the sampling step.
    const centerOffset = (stride - 1) / 2;
    const low = Math.max(
      0,
      Math.ceil(Math.min(...domain) + centerOffset - INDEX_ROUNDING_TOLERANCE),
    );
    const high = Math.min(
      level.dimensions[axis] - 1,
      Math.floor(Math.max(...domain) - 1 - centerOffset + INDEX_ROUNDING_TOLERANCE),
    );

    if (low > high) {
      return undefined;
    }

    const requested =
      low + Math.floor((Math.min(...window) - centerOffset - low) / stride) * stride;

    start[axis] = Math.max(low, Math.min(high, requested));
    end[axis] =
      Math.min(
        high,
        start[axis] + Math.max(0, Math.ceil((Math.max(...window) - start[axis]) / stride)) * stride,
      ) + 1;
    end[axis] = start[axis] + Math.floor((end[axis] - 1 - start[axis]) / stride) * stride + 1;
  }

  return { start, end, step: [stride, stride, verticalRegion.step?.[2] ?? 1] };
}

/** Includes the extra map rows needed to resample geographic values near the poles. */
function getProjectedSampleCount(
  level: GridViewLevel,
  region: GridRegion,
  sourceBounds: GridBounds,
): number {
  const stride = region.step?.[0] ?? 1;
  const { start, end } = region;
  const { edges } = level;
  const width = Math.ceil((end[0] - start[0]) / stride);
  const height = Math.ceil((end[1] - start[1]) / stride);

  if (edges.crs !== 'EPSG:4326') {
    return width * height;
  }

  const coverage = extendToSourceBounds(
    [
      edges.x + (start[0] + 0.5 - stride / 2) * edges.dx,
      edges.y + (end[1] - 0.5 + stride / 2) * edges.dy,
      edges.x + (end[0] - 0.5 + stride / 2) * edges.dx,
      edges.y + (start[1] + 0.5 - stride / 2) * edges.dy,
    ],
    sourceBounds,
    [edges.dx * stride, edges.dy * stride],
  );
  const mapStart = lngLatToWorld([0, coverage[3]])[1];
  const mapEnd = lngLatToWorld([0, coverage[1]])[1];
  const mapSpacing = lngLatToWorld([Math.abs(edges.dx) * stride, 0])[0] - lngLatToWorld([0, 0])[0];
  // Geographic latitude rows are not evenly spaced in Web Mercator. A square
  // map grid can therefore need more rows than the native region near the poles.
  const projectedHeight =
    Math.ceil(Math.abs(mapEnd - mapStart) / mapSpacing) + MAP_ALIGNMENT_PADDING;

  return (width + MAP_ALIGNMENT_PADDING) * Math.max(height, projectedHeight);
}
