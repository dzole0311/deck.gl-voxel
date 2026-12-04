import { getCellMeshBounds, prepareCellMesh, type Vector3 } from 'deck.gl-voxel';
import { ChunkCache } from '../chunks/chunk-cache.js';
import type { SourceChunkCache } from '../chunks/source-chunk-cache.js';
import type { VoxelDebugState } from '../diagnostics.js';
import type { PreparedGrid } from '../grid-preparation/grid-types.js';
import { MAX_CELL_MESH_BYTES, prepareGridCells } from '../renderer-inputs/prepare-cells.js';
import type { ZarrCellDisplay } from '../zarr-voxel-layer-props.js';
import type { GridViewOptions, GridViewReader } from './grid-view-reader.js';
import { type CellRegionSelection, MAX_CELL_REGIONS } from './select-cell-regions.js';

// Three region jobs can read and build meshes together. This bounds temporary
// grids across fields sharing a cache while allowing network and CPU work to overlap.
const MAX_REGION_PREPARATIONS = 3;

type RegionPreparation = (signal: AbortSignal) => Promise<void>;
const queues = new WeakMap<SourceChunkCache, ChunkCache<RegionPreparation, void>>();

/** Reuses chunk scheduling for pending work only. No prepared grids are cached here. */
function prepareRegion(
  cache: SourceChunkCache,
  task: RegionPreparation,
  signal: AbortSignal,
  priority: number,
): Promise<void> {
  let queue = queues.get(cache);

  if (!queue) {
    queue = new ChunkCache({
      maxBytes: 0,
      maxRequests: MAX_REGION_PREPARATIONS,
      load: (prepare, signal) => prepare(signal),
      // Every completed job exceeds the zero-byte budget so only pending jobs remain.
      byteLength: () => 1,
    });
    queues.set(cache, queue);
  }

  return queue.read(task, signal, priority);
}

interface CellRegion {
  plan: CellRegionSelection;
  cells: readonly ZarrCellDisplay[];
  /** A pending refinement must not replace the description of the meshes we already have. */
  completedPlan: CellRegionSelection | undefined;
  selected: boolean;
  /** Previous coverage stays drawn until the new camera selection is ready. */
  displayed: boolean;
  status: 'queued' | 'loading' | 'ready' | 'cached' | 'cancelled' | 'error';
  binningKey: string;
  bounds?: readonly [number, number, number, number, number, number];
}

/**
 * Prepares native cell regions for one layer and keeps reusable meshes within
 * its budget. Each region uses the shared GridReader and mesher. A replacement
 * becomes visible when its own meshes are ready. Dense preparation arrays are
 * then released.
 * The layer owns cancellation and the caller still owns a supplied source reader.
 */
export class CellRegionLoading {
  private readonly regions = new Map<string, CellRegion>();
  private selectionKey = '';
  private excludedSources: GridViewOptions['excludeSources'];
  private options: GridViewOptions | undefined;
  private frameIndex = 0;

  get cells(): readonly ZarrCellDisplay[] {
    return [...this.regions.values()]
      .filter((region) => region.displayed)
      .flatMap((region) => region.cells);
  }

  get plans(): ReadonlyMap<string, CellRegionSelection> {
    return new Map(
      [...this.regions].map(([id, region]) => [id, region.completedPlan ?? region.plan]),
    );
  }

  /**
   * Releases retained meshes and empty-region records after the layer cancels its reads.
   * Source chunks remain available in the shared cache.
   */
  clear(): void {
    this.regions.clear();
    this.options = undefined;
    this.excludedSources = undefined;
    this.selectionKey = '';
  }

  /**
   * Prepares selected regions in camera order and publishes each completed region.
   * Camera changes reuse completed matching regions. Time and ownership changes
   * discard their old displays so frames or survey ownership are never mixed.
   */
  async read(
    reader: GridViewReader,
    plans: readonly CellRegionSelection[],
    frameIndex: number,
    options: GridViewOptions,
    rendering: {
      readonly binCount: number;
      readonly valueRange: readonly [number, number];
      readonly onUpdate: () => void;
      readonly onGridLoad: (grid: PreparedGrid) => void;
    },
  ): Promise<void> {
    const work = new AbortController();
    const signal = AbortSignal.any([options.signal, work.signal]);
    signal.throwIfAborted();
    const selectionKey = JSON.stringify([
      frameIndex,
      reader.gridReader.resolveSelection(frameIndex, options.selection),
    ]);
    const excluded = options.excludeSources ?? [];
    const sameOwners =
      excluded.length === (this.excludedSources?.length ?? 0) &&
      excluded.every((source, index) => source === this.excludedSources?.[index]);

    if (this.selectionKey !== selectionKey || !sameOwners) {
      this.regions.clear();
    }

    this.selectionKey = selectionKey;
    this.excludedSources = [...excluded];
    this.frameIndex = frameIndex;
    const binningKey = JSON.stringify([rendering.binCount, rendering.valueRange]);
    const heightChanged = this.options?.exaggeration !== options.exaggeration;
    this.options = options;

    for (const region of this.regions.values()) {
      region.selected = false;

      if (heightChanged) {
        delete region.bounds;
      }
    }

    for (const plan of plans) {
      const old = this.regions.get(plan.id);
      const region: CellRegion = old ?? {
        plan,
        cells: [],
        completedPlan: undefined,
        selected: true,
        displayed: true,
        status: 'queued',
        binningKey,
      };
      const matching = this.matchesPlan(region, plan);

      region.plan = plan;
      region.selected = true;
      region.displayed = true;
      region.status = matching ? 'cached' : 'queued';
      // Map order records recent use. Revisited regions survive before old
      // unused regions when the mesh or record budget needs room.
      this.regions.delete(plan.id);
      this.regions.set(plan.id, region);
    }

    this.trimUnused();
    rendering.onUpdate();
    const tasks = plans.map(async (plan) => {
      const region = this.regions.get(plan.id);

      if (!region) {
        throw new Error('The selected cell region is missing.');
      }

      const matching = this.matchesPlan(region, plan);

      if (matching && region.binningKey === binningKey) {
        return;
      }

      await prepareRegion(
        reader.gridReader.cache,
        async (workSignal) => {
          region.status = 'loading';
          let cells: readonly ZarrCellDisplay[];

          if (matching) {
            cells = await Promise.all(
              region.cells.map(async (cell) => ({
                ...cell,
                mesh: await prepareCellMesh(
                  cell.mesh.grid,
                  rendering.binCount,
                  rendering.valueRange,
                  workSignal,
                ),
              })),
            );
          } else {
            const grid = await reader.gridReader.read(frameIndex, {
              signal: workSignal,
              levelIndex: plan.levelIndex,
              region: plan.region,
              nativeRegion: plan.nativeRegion,
              priority: plan.priority,
              ...(options.selection && { selection: options.selection }),
              ...(options.excludeSources && { excludeSources: options.excludeSources }),
            });
            workSignal.throwIfAborted();
            const meshes = await prepareGridCells(
              grid,
              rendering.binCount,
              rendering.valueRange,
              workSignal,
            );

            cells = meshes
              .filter((mesh) => mesh.count > 0)
              .map((mesh, index) => ({
                id: `${plan.id}:${index}`,
                mesh,
                field: grid.field,
              }));
            workSignal.throwIfAborted();
            signal.throwIfAborted();
            rendering.onGridLoad(grid);
          }

          workSignal.throwIfAborted();
          signal.throwIfAborted();
          this.trimUnused({ region, cells });

          region.cells = cells;
          region.binningKey = binningKey;
          region.completedPlan = plan;
          region.status = 'ready';
          delete region.bounds;
          rendering.onUpdate();
        },
        signal,
        plan.priority,
      ).catch((error: unknown) => {
        // A cancelled camera read may settle after the next read has reused
        // this region. It must not overwrite that newer request's status.
        if (this.options === options) {
          region.status = signal.aborted ? 'cancelled' : 'error';
        }

        work.abort(error);

        throw error;
      });
    });

    // Observe every job failure. A failed region cancels its siblings so none
    // can publish late results into a newer camera selection.
    const outcomes = await Promise.allSettled(tasks);
    const failed = outcomes.find((outcome) => outcome.status === 'rejected');

    if (failed?.status === 'rejected') {
      throw failed.reason;
    }

    signal.throwIfAborted();

    // Keep previous coverage while this camera selection loads. Once it is
    // ready only selected regions draw. Unselected meshes remain reusable on CPU.
    for (const region of this.regions.values()) {
      region.displayed = region.selected;
    }

    rendering.onUpdate();
  }

  private matchesPlan(region: CellRegion, plan: CellRegionSelection): boolean {
    const completed = region.completedPlan;

    return (
      completed !== undefined &&
      completed.levelIndex === plan.levelIndex &&
      completed.region.start.every(
        (start, axis) =>
          start === plan.region.start[axis] &&
          completed.region.end[axis] === plan.region.end[axis] &&
          (completed.region.step?.[axis] ?? 1) === (plan.region.step?.[axis] ?? 1),
      )
    );
  }

  /** Drops old unused meshes first. Selected meshes must fit the same field budget. */
  private trimUnused(replacement?: {
    readonly region: CellRegion;
    readonly cells: readonly ZarrCellDisplay[];
  }): void {
    const bytesFor = (region: CellRegion): number =>
      (replacement?.region === region ? replacement.cells : region.cells).reduce(
        (bytes, cell) => bytes + cell.mesh.bytes,
        0,
      );
    let bytes = [...this.regions.values()].reduce((sum, region) => sum + bytesFor(region), 0);

    for (const [id, region] of this.regions) {
      if (bytes <= MAX_CELL_MESH_BYTES && this.regions.size <= MAX_CELL_REGIONS) {
        break;
      }

      if (!region.selected) {
        this.regions.delete(id);
        bytes -= bytesFor(region);
      }
    }

    if (bytes > MAX_CELL_MESH_BYTES) {
      throw new Error(
        'Selected native cell meshes exceed the 256 MiB display budget. Limit the source region.',
      );
    }
  }

  /** Reports selected and retained cell regions in normalized display coordinates. */
  getDebugState(reader: GridViewReader): VoxelDebugState | undefined {
    const options = this.options;
    const geometry = options?.displayGeometry ?? reader.geometry;

    if (!options || !geometry) {
      return undefined;
    }

    const origin = geometry.origin ?? [0, 0, 0];
    const spacing = geometry.spacing ?? [1, 1, 1];
    const normalize = (point: Vector3): Vector3 => [
      (point[0] - origin[0]) / (spacing[0] * geometry.dimensions[0]),
      (point[1] - origin[1]) / (spacing[1] * geometry.dimensions[1]),
      (point[2] - origin[2]) / (spacing[2] * geometry.dimensions[2]),
    ];

    return {
      unit: 'region',
      frameIndex: this.frameIndex,
      geometry,
      volumeToClip: options.volumeToClip,
      cacheBytes: reader.gridReader.cache.byteLength,
      maxCacheBytes: reader.gridReader.cache.maxBytes,
      reusedView: [...this.regions.values()]
        .filter((region) => region.selected)
        .every((region) => region.status === 'cached'),
      chunks: [...this.regions.values()].map((region) => {
        region.bounds ??= region.cells.reduce<
          readonly [number, number, number, number, number, number]
        >(
          (bounds, cell) => {
            const next = getCellMeshBounds(cell.mesh, options.exaggeration ?? 1);

            return [
              Math.min(bounds[0], next[0]),
              Math.min(bounds[1], next[1]),
              Math.min(bounds[2], next[2]),
              Math.max(bounds[3], next[3]),
              Math.max(bounds[4], next[4]),
              Math.max(bounds[5], next[5]),
            ];
          },
          [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity],
        );
        const bounds = region.bounds;
        const first = region.cells.length
          ? normalize([bounds[0], bounds[1], bounds[2]])
          : region.plan.min;
        const last = region.cells.length
          ? normalize([bounds[3], bounds[4], bounds[5]])
          : region.plan.max;

        return {
          id: region.plan.id,
          min: [
            Math.min(first[0], last[0]),
            Math.min(first[1], last[1]),
            Math.min(first[2], last[2]),
          ],
          max: [
            Math.max(first[0], last[0]),
            Math.max(first[1], last[1]),
            Math.max(first[2], last[2]),
          ],
          selected: region.selected,
          status: region.selected ? region.status : 'outside',
          priority: region.plan.priority,
          details: `${reader.gridReader.field.array.path} level ${region.plan.levelIndex}`,
          empty: Boolean(region.completedPlan) && !region.cells.length,
        };
      }),
    };
  }
}
