import { apply, compose, invert, translation } from '@developmentseed/affine';
import { type CellMesh, prepareCellMesh } from 'deck.gl-voxel';
import { GridSampleStatus, type PreparedGrid } from '../grid-preparation/grid-types.js';
import {
  getAxisCellBounds,
  getRegularVerticalAxis,
} from '../grid-preparation/vertical-coordinates.js';
import {
  extendToSourceBounds,
  type GridBounds,
  getGridEdges,
  getGridElevationScale,
  projectGridPoint,
} from './map-coordinates.js';

/**
 * Estimated bytes per input sample before boxes with the same color can be merged.
 * A run stores eight float32 fields and can exist in both a staging block and
 * the final array. Each sample also needs its two height edges and value and
 * loaded/missing flag. Reserve space for ground height and map scale and source
 * index too. This estimates the arrays created here rather than all browser memory.
 */
const MAX_CELL_BYTES =
  2 * 8 * Float32Array.BYTES_PER_ELEMENT +
  2 * Float64Array.BYTES_PER_ELEMENT +
  Float32Array.BYTES_PER_ELEMENT +
  Uint8Array.BYTES_PER_ELEMENT +
  3 * Float32Array.BYTES_PER_ELEMENT;

/**
 * Geographic cells need one mesh per latitude row because Mercator row sizes
 * differ. Cap the resulting mesh count at 4096 to avoid creating thousands more
 * renderer sublayers. This is an application limit rather than a Zarr limit.
 */
const MAX_GEOGRAPHIC_ROWS = 4096;

/**
 * Allows up to 256 MiB for one preparation or the retained meshes of one native-cell field.
 * Source chunk caching and GPU buffers have separate memory costs.
 */
export const MAX_CELL_MESH_BYTES = 256 * 1024 * 1024;

// Yield between row meshes after roughly 8 ms of work to leave time for input
// and drawing. This is a scheduling target rather than a guarantee for a single row.
const PREPARATION_YIELD_INTERVAL_MS = 8;

/**
 * Builds cell meshes from shared samples and keeps stored physical cell bounds.
 * Geographic rows use separate meshes because row heights on the map change with latitude.
 * Point heights use edges halfway between centers. A missing neighboring height leaves a gap.
 * A single height needs explicit bounds or regular placement to define cell thickness.
 * Returned meshes own their arrays. VoxelLayer applies display exaggeration and clipping.
 * @param sourceBounds - Full source XY extent. Nearby outer cells extend to these edges.
 */
export async function prepareGridCells(
  grid: PreparedGrid,
  binCount: number,
  valueRange: readonly [number, number],
  signal?: AbortSignal,
  sourceBounds?: GridBounds,
): Promise<CellMesh[]> {
  const displayed = grid.nativeCoverage ?? grid;
  const edges = getGridEdges(displayed);

  if (edges.crs === 'EPSG:4326' && displayed.dimensions[1] > MAX_GEOGRAPHIC_ROWS) {
    throw new Error(
      `Geographic cells support up to ${MAX_GEOGRAPHIC_ROWS} row meshes. Select a smaller region or a larger Y step.`,
    );
  }

  if (grid.nativeCoverage) {
    return prepareNativeCoverageCells(grid, binCount, valueRange, signal);
  }

  const [width, height, depth] = grid.dimensions;

  if (
    grid.values.length * MAX_CELL_BYTES + width * height * Float32Array.BYTES_PER_ELEMENT >
    MAX_CELL_MESH_BYTES
  ) {
    throw new Error(
      'Prepared cells exceed the 256 MiB mesh allocation limit. Select a smaller region or a larger step.',
    );
  }

  const farX = edges.x + width * edges.dx;
  const farY = edges.y + height * edges.dy;
  const coverage = extendToSourceBounds(
    [
      Math.min(edges.x, farX),
      Math.min(edges.y, farY),
      Math.max(edges.x, farX),
      Math.max(edges.y, farY),
    ],
    sourceBounds,
    [edges.dx, edges.dy],
  );

  const rowsPerMesh = edges.crs === 'EPSG:4326' ? 1 : height;
  const meshes: CellMesh[] = [];
  const planeSize = width * height;
  let deadline = performance.now() + PREPARATION_YIELD_INTERVAL_MS;

  for (let firstRow = 0; firstRow < height; firstRow += rowsPerMesh) {
    signal?.throwIfAborted();

    const rowY = edges.y + firstRow * edges.dy;
    const first = projectGridPoint(edges.x, rowY, edges.crs);
    const last = projectGridPoint(
      edges.x + width * edges.dx,
      rowY + rowsPerMesh * edges.dy,
      edges.crs,
    );
    const outerFirst = projectGridPoint(
      edges.dx > 0 ? coverage[0] : coverage[2],
      firstRow === 0 ? (edges.dy > 0 ? coverage[1] : coverage[3]) : rowY,
      edges.crs,
    );
    const outerLast = projectGridPoint(
      edges.dx > 0 ? coverage[2] : coverage[0],
      firstRow + rowsPerMesh === height
        ? edges.dy > 0
          ? coverage[3]
          : coverage[1]
        : rowY + rowsPerMesh * edges.dy,
      edges.crs,
    );
    const values = new Float32Array(width * rowsPerMesh * depth).fill(Number.NaN);
    const validity = new Uint8Array(values.length);
    const bounds = new Float64Array(values.length * 2).fill(Number.NaN);

    for (let z = 0; z < depth; z++) {
      for (let y = 0; y < rowsPerMesh; y++) {
        for (let x = 0; x < width; x++) {
          const source = x + width * (firstRow + y) + planeSize * z;
          const target = x + width * (y + rowsPerMesh * z);
          const interval = getCellInterval(grid, source, z, planeSize);

          if (!interval || grid.readiness[source] !== GridSampleStatus.Valid) {
            continue;
          }

          checkCellHeightPrecision(interval[0], interval[1]);

          values[target] = grid.values[source] ?? Number.NaN;
          validity[target] = 1;
          bounds[2 * target] = interval[0];
          bounds[2 * target + 1] = interval[1];
        }
      }
    }

    // Physical heights stay unchanged. The renderer stretches them about the
    // stored local ground surface when one is present or about zero otherwise.
    const mesh = await prepareCellMesh(
      {
        dimensions: [width, rowsPerMesh, depth],
        origin: [first[0], first[1], 0],
        // Explicit verticalBounds replaces regular Z geometry. The unit Z step
        // only satisfies the regular-grid shape and does not stand for one meter per layer.
        spacing: [(last[0] - first[0]) / width, (last[1] - first[1]) / rowsPerMesh, 1],
        ...(sourceBounds && {
          horizontalBounds: [outerFirst[0], outerFirst[1], outerLast[0], outerLast[1]] as const,
        }),
        verticalBounds: { layout: 'columns', values: bounds },
        values,
        valueDimensions: [width, rowsPerMesh, depth],
        valueResolutionScale: 1,
        validity,
        ground:
          grid.ground?.slice(firstRow * width, (firstRow + rowsPerMesh) * width) ??
          new Float32Array(width * rowsPerMesh),
        elevationScales: Float32Array.from({ length: rowsPerMesh }, (_, y) =>
          getGridElevationScale(edges.x, rowY + (y + 0.5) * edges.dy, edges.crs),
        ),
      },
      binCount,
      valueRange,
      signal,
    );

    meshes.push(mesh);

    // Small row meshes can finish without yielding. Pause here to keep the UI responsive.
    if (performance.now() >= deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      deadline = performance.now() + PREPARATION_YIELD_INTERVAL_MS;
    }
  }

  return meshes;
}

/** Float32 renderer heights must keep both cell ends distinct or the box would disappear. */
function checkCellHeightPrecision(first: number, last: number): void {
  const start = Math.fround(first);
  const end = Math.fround(last);

  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) {
    throw new Error(
      'Native cell heights cannot be represented by the float32 cell renderer. Choose a regular vertical sampling grid.',
    );
  }
}

/**
 * Uses stored intervals when available or midpoints between neighboring height
 * centers. Outer cells extend by half the nearest spacing. Missing neighbors
 * leave a gap rather than inventing a thickness across unknown heights.
 */
function getCellInterval(
  grid: PreparedGrid,
  index: number,
  z: number,
  planeSize: number,
): readonly [number, number] | undefined {
  const vertical = grid.vertical;

  if (vertical.layout === 'axis') {
    const bounds = getAxisCellBounds(vertical, z);

    return bounds.every(Number.isFinite) ? bounds : undefined;
  }

  const offset = index;
  const stride = planeSize;
  const center = vertical.centers[offset];
  const previous = vertical.centers[offset - stride];
  const next = vertical.centers[offset + stride];

  if (grid.dimensions[2] === 1) {
    throw new Error(
      'A single native height requires interval bounds or explicit regular vertical sampling.',
    );
  }

  const first =
    z === 0 && center !== undefined && next !== undefined
      ? center - (next - center) / 2
      : center !== undefined && previous !== undefined
        ? (previous + center) / 2
        : Number.NaN;
  const last =
    z === grid.dimensions[2] - 1 && center !== undefined && previous !== undefined
      ? center + (center - previous) / 2
      : center !== undefined && next !== undefined
        ? (center + next) / 2
        : Number.NaN;

  return Number.isFinite(first) && Number.isFinite(last) ? [first, last] : undefined;
}

/**
 * Keeps native mask gaps and ground heights while reusing coarser scalar values.
 * Small CPU blocks bound temporary arrays. They are not storage chunks and do
 * not issue reads. All data still comes through shared grid preparation.
 */
async function prepareNativeCoverageCells(
  grid: PreparedGrid,
  binCount: number,
  valueRange: readonly [number, number],
  signal?: AbortSignal,
): Promise<CellMesh[]> {
  const native = grid.nativeCoverage;

  if (!native) {
    return [];
  }

  const [width, height, depth] = native.dimensions;
  const vertical = getRegularVerticalAxis(native.vertical);

  const checkedHeights = new Set<number>();

  const verticalBounds = vertical
    ? undefined
    : {
        layout: 'axis' as const,
        values: Float64Array.from(
          { length: depth * 2 },
          (_, index) =>
            getAxisCellBounds(native.vertical, Math.floor(index / 2))[index % 2] ?? Number.NaN,
        ),
      };
  const toScalar = compose(invert(grid.horizontal.affine), native.horizontal.affine);
  const meshes: CellMesh[] = [];
  let meshBytes = 0;
  // A 128-column block keeps draw calls modest. Values stay sparse so empty
  // native cells do not allocate a float each. This size does not change source detail.
  const blockSize = 128;
  const blockRows = native.horizontal.crs?.code === 'EPSG:4326' ? 1 : blockSize;
  let deadline = performance.now() + PREPARATION_YIELD_INTERVAL_MS;

  for (let row = 0; row < height; row += blockRows) {
    for (let column = 0; column < width; column += blockSize) {
      signal?.throwIfAborted();

      // Empty blocks never enter the mesher so they also need an input yield.
      if (performance.now() >= deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        deadline = performance.now() + PREPARATION_YIELD_INTERVAL_MS;
      }

      const w = Math.min(blockSize, width - column);
      const h = Math.min(blockRows, height - row);
      // A field's full height axis can extend well above or below this block.
      // Find measured heights first so empty layers do not allocate arrays or
      // pass through the cell mesher. Gaps inside these bounds remain masked.
      let firstZ = depth;
      let lastZ = 0;
      let measuredCount = 0;

      for (let z = grid.region.start[2]; z < Math.min(depth, grid.region.end[2]); z++) {
        for (let y = 0; y < h; y++) {
          const start = column + width * (row + y + height * z);

          for (const _index of measuredNativeIndices(native.validity, start, start + w)) {
            measuredCount++;
            firstZ = Math.min(firstZ, z);
            lastZ = z + 1;
          }
        }
      }

      if (firstZ === depth) {
        continue;
      }

      const blockDepth = lastZ - firstZ;
      const count = w * h * blockDepth;

      // Only measured cells need scalar values and run storage. Packed flags
      // still describe the full native block. Include both before allocating.
      const blockBytes =
        measuredCount * MAX_CELL_BYTES +
        Math.ceil(count / 8) +
        w * h * Float32Array.BYTES_PER_ELEMENT;

      if (!Number.isSafeInteger(blockBytes) || meshBytes + blockBytes > MAX_CELL_MESH_BYTES) {
        throw new Error('Native cell block exceeds the mesh allocation budget.');
      }

      // A sparse entry needs both its value and its native index. Dense values
      // are cheaper when most positions are measured.
      const sparseValues =
        measuredCount * (Float32Array.BYTES_PER_ELEMENT + Uint32Array.BYTES_PER_ELEMENT) <
        count * Float32Array.BYTES_PER_ELEMENT;
      const values = new Float32Array(sparseValues ? measuredCount : count).fill(Number.NaN);
      const valueIndices = sparseValues ? new Uint32Array(measuredCount) : undefined;
      const validity = new Uint8Array(Math.ceil(count / 8));
      const ground = new Float32Array(w * h);
      let used = 0;

      for (let y = 0; y < h; y++) {
        const firstColumn = column + width * (row + y);
        ground.set(native.ground.subarray(firstColumn, firstColumn + w), w * y);
      }

      for (let z = firstZ; z < lastZ; z++) {
        const sz = Math.min(
          grid.dimensions[2] - 1,
          Math.max(0, Math.round((z - grid.region.start[2]) / (grid.region.step?.[2] ?? 1))),
        );

        for (let y = 0; y < h; y++) {
          const start = column + width * (row + y + height * z);

          for (const source of measuredNativeIndices(native.validity, start, start + w)) {
            const x = source - start;
            const point = apply(toScalar, column + x, row + y);
            // The native footprint owns the outside cell edges. Reuse its nearest
            // selected scalar sample there even when coarse centers stop earlier.
            const sx = Math.max(0, Math.min(grid.dimensions[0] - 1, Math.floor(point[0] + 0.5)));
            const sy = Math.max(0, Math.min(grid.dimensions[1] - 1, Math.floor(point[1] + 0.5)));

            const value =
              native.values[sx + grid.dimensions[0] * (sy + grid.dimensions[1] * sz)] ?? Number.NaN;

            if (Number.isFinite(value)) {
              const target = x + w * (y + h * (z - firstZ));
              validity[target >> 3] = (validity[target >> 3] ?? 0) | (1 << (target & 7));

              if (!checkedHeights.has(z)) {
                const bounds = getAxisCellBounds(native.vertical, z);

                if (bounds.every(Number.isFinite)) {
                  checkCellHeightPrecision(bounds[0], bounds[1]);
                }

                checkedHeights.add(z);
              }

              // Z then Y then X traversal keeps these native indices sorted,
              // as required by the existing sparse CellGrid representation.
              if (valueIndices) {
                values[used] = value;
                valueIndices[used] = target;
              } else {
                values[target] = value;
              }

              used++;
            }
          }
        }
      }

      if (!used) {
        continue;
      }

      const horizontal = {
        ...native.horizontal,
        affine: compose(native.horizontal.affine, translation(column, row)),
      };
      const edges = getGridEdges({ horizontal });
      const first = projectGridPoint(edges.x, edges.y, edges.crs);
      const last = projectGridPoint(edges.x + w * edges.dx, edges.y + h * edges.dy, edges.crs);

      const mesh = await prepareCellMesh(
        {
          dimensions: [w, h, blockDepth],
          origin: [first[0], first[1], vertical ? vertical.origin + firstZ * vertical.spacing : 0],
          spacing: [(last[0] - first[0]) / w, (last[1] - first[1]) / h, vertical?.spacing ?? 1],
          ...(verticalBounds && {
            verticalBounds: {
              ...verticalBounds,
              values: verticalBounds.values.slice(firstZ * 2, lastZ * 2),
            },
          }),
          values: valueIndices && used < values.length ? values.slice(0, used) : values,
          ...(valueIndices && {
            valueIndices: used === valueIndices.length ? valueIndices : valueIndices.slice(0, used),
          }),
          valueDimensions: [w, h, blockDepth],
          valueResolutionScale: 1,
          validity,
          validityIsBitPacked: true,
          ground,
          elevationScales: Float32Array.from({ length: h }, (_, y) =>
            getGridElevationScale(edges.x, edges.y + (y + 0.5) * edges.dy, edges.crs),
          ),
        },
        binCount,
        valueRange,
        signal,
      );
      meshBytes += mesh.bytes;

      if (meshBytes > MAX_CELL_MESH_BYTES) {
        throw new Error('Native cell meshes exceed the 256 MiB allocation budget.');
      }

      meshes.push(mesh);
    }
  }

  return meshes;
}

/** Skips eight empty native positions together when a packed mask byte is zero. */
function* measuredNativeIndices(mask: Uint8Array, start: number, end: number): Generator<number> {
  let index = start;

  while (index < end) {
    const byteIndex = Math.floor(index / 8);
    const nextByte = Math.min(end, (byteIndex + 1) * 8);
    const measured = mask[byteIndex] ?? 0;

    if (!measured) {
      index = nextByte;
      continue;
    }

    while (index < nextByte) {
      if (measured & (1 << (index % 8))) {
        yield index;
      }

      index++;
    }
  }
}
