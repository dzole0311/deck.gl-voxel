import { Matrix4 } from '@math.gl/core';
import type { Vector3, VoxelGeometry } from 'deck.gl-voxel';
import type { FieldMetadata } from '../arrays/array-interpretation.js';
import type { VoxelDebugChunk, VoxelDebugState } from '../diagnostics.js';
import { getGridDimensions, getGridLimits } from '../grid-preparation/grid-geometry.js';
import type {
  GridRegion,
  GridVerticalAxis,
  GridVerticalCoordinates,
  PreparedGrid,
} from '../grid-preparation/grid-types.js';
import {
  createRegularVerticalCoordinates,
  getAxisCellBounds,
  getRegularVerticalAxis,
} from '../grid-preparation/vertical-coordinates.js';
import { GridReader, type ZarrGridReaderOptions } from '../grid-reader.js';
import { openZarrGridReader } from '../open-grid-reader.js';
import {
  type GridBounds,
  getGridEdges,
  projectGridPoint,
} from '../renderer-inputs/map-coordinates.js';
import type { MercatorResamplingPlan } from '../renderer-inputs/mercator-resampling.js';
import {
  createGridVolumeGeometry,
  createGridVolumeLayout,
} from '../renderer-inputs/prepare-volume.js';
import type { ZarrStoreInput } from '../storage/store-types.js';
import { type CellRegionSelection, selectCellRegions } from './select-cell-regions.js';
import { type GridViewLevel, selectGridView } from './select-grid-view.js';
import {
  describeGridRegionChunks,
  type GridChunkSelection,
  getChunkOutputRanges,
  getReadPriority,
  selectGridChunks,
} from './visible-chunks.js';

/**
 * Camera request for display bounds normalized from [0, 0, 0] to [1, 1, 1].
 * volumeToClip maps those positions to the camera's [x, y, z, w] coordinates.
 * A point is inside when x and y and z are each between -w and w.
 * Keep w until after visibility checks so boxes crossing
 * behind the camera are not discarded early.
 */
export interface GridViewOptions {
  /** Display bounds after cell height stretching. Source preparation keeps physical heights. */
  readonly displayGeometry?: VoxelGeometry;
  readonly exaggeration?: number;
  /** Earlier selected sources whose valid native samples own overlaps. */
  readonly excludeSources?: readonly GridReader[];
  /** Fixed indices for extra dimensions such as forecast run. Use frameIndex for time. */
  readonly selection?: Readonly<Record<number, number>>;

  /** Prepared sample progress shared by both renderers. */
  readonly onGridProgress?: ((grid: PreparedGrid) => void) | undefined;

  /**
   * Viewport width and height in CSS pixels. Enables adaptive camera reads when configured.
   * Omit to read the configured region without changing its resolution or sampling step.
   */
  readonly viewportSize?: readonly [number, number];

  /**
   * Height scale used for chunk inspector bounds. Cells use latitude and volumes use uniform.
   * @default 'uniform'
   */
  readonly elevationMode?: 'uniform' | 'latitude';
  readonly volumeToClip: readonly number[];
  readonly signal: AbortSignal;
  readonly clipBounds?: readonly [number, number, number, number, number, number];

  /**
   * Added to each chunk's distance from the screen center. Lower totals start first.
   * Reads that have already started are not interrupted.
   * @default 0
   */
  readonly priority?: number;
}

/** One view of a shared source. Disposing it never closes a caller-owned GridReader. */
export interface GridViewReader {
  readonly gridReader: GridReader;

  /**
   * Full navigation extent in display coordinates. Adaptive reads keep these bounds
   * while their prepared regions and resolutions change.
   */
  readonly geometry: VoxelGeometry | undefined;

  /** Conservative physical-meter ground range for cell camera bounds. */
  readonly groundRange?: readonly [number, number];

  /** Available time indices. Static fields have one frame. */
  readonly frameCount: number;

  /** Fixed common units per physical meter for adaptive volume rendering. */
  readonly volumeElevationScale?: number;

  /** Full source XY extent in source coordinates before camera cropping. */
  readonly sourceBounds?: GridBounds;

  /**
   * Plans independently displayed native cells when a native mask is configured.
   * Returns undefined for readers that use one prepared view instead.
   * Does not read chunks or change the current display.
   */
  selectCellRegions?(
    options: GridViewOptions,
    previous?: ReadonlyMap<string, CellRegionSelection>,
  ): readonly CellRegionSelection[] | undefined;

  /** Reads diagnostics without fetching data or changing scheduling priority. */
  getDebugState(): VoxelDebugState | undefined;

  /** Cancels this view. A source supplied by the caller remains usable by other views. */
  dispose(): void;

  /**
   * Declared resolution asset path for the last prepared grid. Direct arrays use '.'.
   * Before the first read this is the level selected during opening.
   */
  readonly levelPath: string;

  /**
   * Prepares values and physical coordinates without GPU
   * resources. Treat cached arrays as read-only.
   */
  readPrepared(frameIndex: number, options?: GridViewOptions): Promise<PreparedGrid>;
}

/**
 * Opens a numeric Zarr view for either render mode.
 * GeoZarr supplies map placement. Plain Zarr needs an explicit layout.
 * Opening reads metadata and the physical coordinates needed for map bounds.
 * It does not read scalar chunks.
 * An existing GridReader shares source chunks but keeps its own options and cache budget.
 * Dispose releases this view. It also disposes the source if this function opened it.
 * @throws If selection or placement is unsupported.
 */
export async function openZarrGridViewReader(
  input: ZarrStoreInput | GridReader,
  options: ZarrGridReaderOptions = {},
): Promise<GridViewReader> {
  const ownsSource = !(input instanceof GridReader);
  const source = input instanceof GridReader ? input : await openZarrGridReader(input, options);
  const sourceOptions = source.options;
  let groundRange: readonly [number, number] | undefined;

  const cancelOpening = (): void => source.dispose();

  if (ownsSource) {
    options.signal?.addEventListener('abort', cancelOpening, { once: true });
  }

  try {
    groundRange = await source.getGroundRange(options.signal);

    if (sourceOptions.adaptive) {
      const fields = await source.getLevels(options.signal);
      // Explicit regions are source indices in the array selected during opening.
      // Without a region use the finest declared level to describe the full extent.
      const baseIndex = sourceOptions.region
        ? fields.findIndex((field) => field.array.path === source.field.array.path)
        : 0;
      const base = fields[baseIndex];

      if (!base) {
        throw new Error('The configured array is missing from its resolution levels.');
      }

      const dimensions = getGridDimensions(base);
      const domain: GridRegion = sourceOptions.region ?? { start: [0, 0, 0], end: dimensions };
      // One XY column is enough to read a shared height axis and affine placement.
      // Explicit output heights can describe navigation without decoding per-column
      // source heights. Actual sample preparation still reads those source coordinates.
      const descriptions = await Promise.all(
        fields.map((_, levelIndex) =>
          source.describe(0, options.signal, {
            useOutputVertical: true,
            levelIndex,
            region: {
              start: [0, 0, domain.start[2]],
              end: [1, 1, domain.end[2]],
              step: [1, 1, domain.step?.[2] ?? 1],
            },
          }),
        ),
      );
      const baseDescription = await source.describe(0, options.signal, {
        useOutputVertical: true,
        levelIndex: baseIndex,
        region: {
          start: [...domain.start],
          end: [domain.start[0] + 1, domain.start[1] + 1, domain.end[2]],
          step: [1, 1, domain.step?.[2] ?? 1],
        },
      });
      const native = baseDescription.vertical;
      let regular = sourceOptions.vertical ?? getRegularVerticalAxis(native);

      // Navigation needs a simple box even when cell intervals have unequal heights.
      // This average spacing describes only that box. The prepared cell values
      // keep their native intervals and are not moved onto this navigation axis.
      if (!regular && native.layout === 'axis') {
        const firstEdge = getAxisCellBounds(native, 0)[0];
        const lastEdge = getAxisCellBounds(native, native.centers.length - 1)[1];

        if (Number.isFinite(firstEdge) && Number.isFinite(lastEdge) && firstEdge !== lastEdge) {
          regular = {
            origin: firstEdge,
            spacing: (lastEdge - firstEdge) / native.centers.length,
            count: native.centers.length,
          };
        }
      }

      if (!regular) {
        throw new Error(
          'Adaptive map views require a shared physical height axis or an explicit vertical sampling grid.',
        );
      }

      const geometry = createGridVolumeGeometry({
        ...baseDescription,
        dimensions: [
          domain.end[0] - domain.start[0],
          domain.end[1] - domain.start[1],
          regular.count,
        ],
        vertical: createRegularVerticalCoordinates(regular),
      });
      const levels = descriptions.map((description, index) => ({
        dimensions: getGridDimensions(fields[index] ?? base),
        edges: getGridEdges(description),
      }));
      const edges = getGridEdges(baseDescription);
      const endX = edges.x + (domain.end[0] - domain.start[0]) * edges.dx;
      const endY = edges.y + (domain.end[1] - domain.start[1]) * edges.dy;
      const sourceBounds: GridBounds = [
        Math.min(edges.x, endX),
        Math.min(edges.y, endY),
        Math.max(edges.x, endX),
        Math.max(edges.y, endY),
      ];

      return createGridViewReader(
        source,
        geometry,
        undefined,
        ownsSource,
        {
          levels,
          domain,
          outputDepth: regular.count,
          vertical: descriptions.map((description) => description.vertical),
          outputVertical: regular,
          sourceBounds,
        },
        groundRange,
      );
    }

    const coordinate = source.field.coordinates.find((entry) => entry.role === 'z');
    const hasColumnHeights = coordinate && coordinate.array.shape.length > 1;
    const description = hasColumnHeights ? undefined : await source.describe(0, options.signal);
    const regular =
      sourceOptions.vertical ?? (description && getRegularVerticalAxis(description.vertical));
    let geometry: VoxelGeometry | undefined;
    let resampling: MercatorResamplingPlan | undefined;

    if (description && regular) {
      const grid = { ...description, vertical: createRegularVerticalCoordinates(regular) };
      const edges = getGridEdges(grid);
      const canProjectVolume = edges.crs !== 'EPSG:4326' || (edges.dx > 0 && edges.dy < 0);
      const layout = canProjectVolume ? createGridVolumeLayout(grid) : undefined;

      geometry = layout?.geometry;
      resampling = layout?.resampling;
    }

    return createGridViewReader(source, geometry, resampling, ownsSource, undefined, groundRange);
  } catch (error) {
    if (ownsSource) {
      source.dispose();
    }

    throw error;
  } finally {
    options.signal?.removeEventListener('abort', cancelOpening);
  }
}

/** Each view owns its prepared grid and cancellation. Source chunks stay in the shared reader. */
function createGridViewReader(
  source: GridReader,
  geometry: VoxelGeometry | undefined,
  resampling: MercatorResamplingPlan | undefined,
  ownsSource: boolean,
  adaptive?: {
    readonly levels: readonly GridViewLevel[];
    readonly domain: GridRegion;
    readonly outputDepth: number;
    readonly vertical: readonly GridVerticalCoordinates[];
    readonly outputVertical: GridVerticalAxis;
    readonly sourceBounds: GridBounds;
  },
  groundRange?: readonly [number, number],
): GridViewReader {
  const lifetime = new AbortController();
  const volumeElevationScale =
    adaptive && geometry?.spacing
      ? geometry.spacing[2] / adaptive.outputVertical.spacing
      : undefined;

  let lastView:
    { key: string; grid: PreparedGrid; excludedSources: readonly GridReader[] } | undefined;
  let debug: VoxelDebugState | undefined;
  let previousLevelIndex: number | undefined;
  let previousStride: number | undefined;
  let debugField: FieldMetadata = source.field;
  let debugCoordinates = new Map<string, readonly number[]>();
  let requestSequence = 0;
  const axes = source.field.dimensions.map((dimension) => dimension.role);
  const spatialAxisIndices: Vector3 = [axes.indexOf('x'), axes.indexOf('y'), axes.indexOf('z')];
  const chunkSize: Vector3 = [
    source.field.array.chunks[spatialAxisIndices[0]] ?? 1,
    source.field.array.chunks[spatialAxisIndices[1]] ?? 1,
    source.field.array.chunks[spatialAxisIndices[2]] ?? 1,
  ];
  // The older chunk-selection path uses the initial array's full regular geometry.
  // Adaptive planning above maps explicit regions and output heights separately.
  const cameraSupported = !source.options.region && !source.options.vertical && Boolean(geometry);

  const readPrepared = async (
    frameIndex: number,
    options?: GridViewOptions,
  ): Promise<PreparedGrid> => {
    lifetime.signal.throwIfAborted();
    options?.signal.throwIfAborted();

    const requestId = ++requestSequence;
    let readField = source.field;
    const selection = source.resolveSelection(frameIndex, options?.selection);

    if (!Number.isFinite(options?.priority ?? 0)) {
      throw new Error('Grid read priority must be finite.');
    }

    const signal = options ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal;
    const camera = options && geometry ? new Matrix4(options.volumeToClip) : undefined;
    const priorityForPosition =
      camera && geometry
        ? (x: number, y: number): number => {
            const point = projectGridPoint(
              x,
              y,
              source.field.geoZarr?.crs.code ?? source.options.layout?.crs,
            );
            const origin = geometry.origin ?? [0, 0, 0];
            const spacing = geometry.spacing ?? [1, 1, 1];
            const projected = camera.transform([
              (point[0] - origin[0]) / (spacing[0] * geometry.dimensions[0]),
              (point[1] - origin[1]) / (spacing[1] * geometry.dimensions[1]),
              0.5,
              1,
            ]);

            return getReadPriority(projected);
          }
        : undefined;
    const chunks: Omit<VoxelDebugChunk, 'status'>[] = [];
    let selectedChunks: GridChunkSelection[] | undefined;
    let plan: ReturnType<typeof selectGridView>;
    let region: GridRegion | undefined;
    let levelIndex: number | undefined;
    const adaptiveCamera = adaptive && geometry && options?.viewportSize;
    const planOptions = adaptiveCamera
      ? {
          levels: adaptive.levels,
          geometry,
          volumeToClip: options.volumeToClip,
          viewportSize: options.viewportSize,
          verticalRegion: adaptive.domain,
          outputDepth: adaptive.outputDepth,
          ...getGridLimits(source.options),
          ...(previousLevelIndex !== undefined && { previousLevelIndex }),
          ...(previousStride !== undefined && { previousStride }),
          ...(options.clipBounds && { clipBounds: options.clipBounds }),
        }
      : undefined;

    if (planOptions && adaptive && geometry && options) {
      plan = selectGridView(planOptions);
      levelIndex = plan?.levelIndex ?? previousLevelIndex ?? 0;
      // Even an empty view returns a valid shaped grid. With no selected chunks
      // the one-column placeholder reads no scalar data and its values stay unread.
      region = plan?.region ?? {
        start: [0, 0, adaptive.domain.start[2]],
        end: [1, 1, adaptive.domain.end[2]],
      };

      const field = (await source.getLevels(signal))[levelIndex];
      const level = adaptive.levels[levelIndex];
      const vertical = adaptive.vertical[levelIndex];

      if (!field || !level || !vertical) {
        throw new Error('The selected resolution has no grid metadata.');
      }

      readField = field;

      const described = plan
        ? describeGridRegionChunks(
            field,
            region,
            selection,
            geometry,
            level.edges,
            vertical,
            adaptive.domain,
            adaptive.outputVertical,
            options.volumeToClip,
            options.elevationMode ?? 'uniform',
          )
        : [];

      selectedChunks = described;
      chunks.push(
        ...described.map((chunk) => ({
          id: chunk.key,
          min: chunk.min,
          max: chunk.max,
          selected: true,
          priority: chunk.priority,
          details: field.array.path,
        })),
      );
    } else if (cameraSupported && options) {
      if (
        options.volumeToClip.length !== 16 ||
        !Array.from(options.volumeToClip).every(Number.isFinite)
      ) {
        throw new Error('volumeToClip must contain sixteen finite values.');
      }

      const clip = options.clipBounds ?? [0, 0, 0, 1, 1, 1];

      if (
        clip.length !== 6 ||
        !clip.every((value) => Number.isFinite(value) && value >= 0 && value <= 1) ||
        [0, 1, 2].some((axis) => (clip[axis] ?? 0) > (clip[axis + 3] ?? 1))
      ) {
        throw new Error('View clipBounds must be ordered normalized bounds.');
      }

      selectedChunks = selectGridChunks(
        {
          dimensions: source.dimensions,
          axes,
          chunks: source.field.array.chunks,
          fixedDimensionIndices: selection,
          spatialAxisIndices,
          chunkSize,
          outputColumnRanges: getChunkOutputRanges(
            resampling?.columns,
            source.dimensions[0],
            chunkSize[0],
          ),
          outputRowRanges: getChunkOutputRanges(
            resampling?.rows,
            source.dimensions[1],
            chunkSize[1],
          ),
        },
        frameIndex,
        options.volumeToClip,
        clip,
        chunks,
      );
    }

    // Camera matrices and inspector height scales do not change prepared values.
    // Reuse the grid when its source selection and required chunk set are identical.
    const key = JSON.stringify([
      frameIndex,
      selection,
      region,
      levelIndex,
      selectedChunks?.map((chunk) => chunk.key).sort(),
    ]);
    const excludedSources = options?.excludeSources ?? [];
    const sameExclusions =
      lastView?.excludedSources.length === excludedSources.length &&
      lastView.excludedSources.every((source, index) => source === excludedSources[index]);
    const reusedView = lastView?.key === key && sameExclusions;
    const coordinatesById = new Map(selectedChunks?.map((chunk) => [chunk.key, chunk.coordinates]));
    const cachedChunkIds = new Set(
      selectedChunks
        ?.filter((chunk) => source.cache.has(readField.array, chunk.coordinates))
        .map((chunk) => chunk.key),
    );
    const updateDebug = (finished: boolean, failure?: 'cancelled' | 'error'): void => {
      if (!options || !geometry || requestId !== requestSequence) {
        return;
      }

      const displayHeight = (fraction: number, lower: boolean): number => {
        const display = options.displayGeometry ?? geometry;
        const height =
          (geometry.origin?.[2] ?? 0) +
          fraction * (geometry.spacing?.[2] ?? 1) * geometry.dimensions[2];
        const exaggeration = options.exaggeration ?? 1;
        const shifts = groundRange?.map(
          (ground) => ground * (volumeElevationScale ?? 1) * (1 - exaggeration),
        ) ?? [0, 0];
        const span = (display.spacing?.[2] ?? 1) * display.dimensions[2];
        const forward = span > 0;
        const shift = lower === forward ? Math.min(...shifts) : Math.max(...shifts);
        const stretched = height * exaggeration + shift;

        return (
          (stretched - (display.origin?.[2] ?? 0)) /
          ((display.spacing?.[2] ?? 1) * display.dimensions[2])
        );
      };

      debugField = readField;
      debugCoordinates = coordinatesById;
      debug = {
        frameIndex,
        geometry: options.displayGeometry ?? geometry,
        volumeToClip: options.volumeToClip,
        cacheBytes: source.cache.byteLength,
        maxCacheBytes: source.cache.maxBytes,
        reusedView,
        chunks: chunks.map((chunk) => {
          const coordinates = coordinatesById.get(chunk.id) ?? chunk.id.split(',').map(Number);
          const status = source.cache.getStatus(readField.array, coordinates);

          return {
            ...chunk,
            ...(groundRange &&
              options.displayGeometry &&
              adaptive && {
                min: [chunk.min[0], chunk.min[1], displayHeight(chunk.min[2], true)] as Vector3,
                max: [chunk.max[0], chunk.max[1], displayHeight(chunk.max[2], false)] as Vector3,
              }),
            status: !chunk.selected
              ? 'outside'
              : cachedChunkIds.has(chunk.id)
                ? 'cached'
                : (failure ?? (finished ? 'ready' : status === 'missing' ? 'queued' : status)),
          };
        }),
      };
    };

    if (reusedView && lastView) {
      updateDebug(true);

      return lastView.grid;
    }

    updateDebug(false);

    try {
      if (
        planOptions &&
        adaptive &&
        plan &&
        !lastView &&
        !source.options.validity &&
        plan.levelIndex < adaptive.levels.length - 1 &&
        options?.onGridProgress
      ) {
        // Publish a coarse preview only before the first completed view. During
        // later pans keep the displayed coverage until the new view is complete.
        // Native coverage can be much larger than a coarse scalar region. Read
        // its planned view directly rather than expanding a whole-field preview.
        const overview = selectGridView({
          ...planOptions,
          fixedLevelIndex: adaptive.levels.length - 1,
        });

        if (overview) {
          const coarse = await source.read(frameIndex, {
            signal,
            ...(options.excludeSources && { excludeSources: options.excludeSources }),
            ...(priorityForPosition && { priorityForPosition }),
            region: overview.region,
            levelIndex: overview.levelIndex,
            ...(options.selection && { selection: options.selection }),
          });

          signal.throwIfAborted();
          options.onGridProgress(coarse);
        }
      }

      const grid = await source.read(frameIndex, {
        signal,
        ...(options?.excludeSources && { excludeSources: options.excludeSources }),
        ...(priorityForPosition && { priorityForPosition }),
        ...(region && { region }),
        ...(levelIndex !== undefined && { levelIndex }),
        ...(options?.priority !== undefined && { priority: options.priority }),
        ...(options?.selection && { selection: options.selection }),
        ...(selectedChunks && {
          readRegions: selectedChunks.map((chunk) => ({
            start: [
              Math.max(region?.start[0] ?? 0, chunk.start[0]),
              Math.max(region?.start[1] ?? 0, chunk.start[1]),
              Math.max(region?.start[2] ?? 0, chunk.start[2]),
            ] as Vector3,
            end: [
              Math.min(region?.end[0] ?? source.dimensions[0], chunk.end[0]),
              Math.min(region?.end[1] ?? source.dimensions[1], chunk.end[1]),
              Math.min(region?.end[2] ?? source.dimensions[2], chunk.end[2]),
            ] as Vector3,
            priority: chunk.priority,
          })),
        }),
        ...(options?.onGridProgress && { onProgress: options.onGridProgress }),
      });

      signal.throwIfAborted();

      // An older read may finish after a newer request. It must not replace the
      // view cache or the resolution history used to plan the next camera read.
      if (requestId === requestSequence) {
        lastView = { key, grid, excludedSources: [...excludedSources] };
        previousLevelIndex = levelIndex;
        previousStride = region?.step?.[0];
      }

      updateDebug(true);

      return grid;
    } catch (error) {
      updateDebug(false, signal.aborted ? 'cancelled' : 'error');

      throw error;
    }
  };

  return {
    gridReader: source,
    ...(groundRange && { groundRange }),
    get geometry() {
      return geometry;
    },
    frameCount: source.frameCount,
    ...(adaptive && { sourceBounds: adaptive.sourceBounds }),
    ...(volumeElevationScale !== undefined && { volumeElevationScale }),
    get levelPath() {
      return lastView?.grid.field.level?.path ?? source.field.level?.path ?? '.';
    },
    readPrepared,
    selectCellRegions(options, previous) {
      if (
        !adaptive ||
        !geometry ||
        !options.viewportSize ||
        !source.options.validity ||
        source.options.vertical ||
        source.options.levelPath
      ) {
        return undefined;
      }

      return selectCellRegions({
        levels: adaptive.levels,
        geometry,
        volumeToClip: options.volumeToClip,
        viewportSize: options.viewportSize,
        domain: adaptive.domain,
        ...getGridLimits(source.options),
        ...(previous && { previous }),
      });
    },
    getDebugState: () =>
      debug && {
        ...debug,
        cacheBytes: source.cache.byteLength,
        chunks: debug.chunks.map((chunk) => {
          if (chunk.status !== 'queued' && chunk.status !== 'loading') {
            return chunk;
          }

          const status = source.cache.getStatus(
            debugField.array,
            debugCoordinates.get(chunk.id) ?? chunk.id.split(',').map(Number),
          );

          return {
            ...chunk,
            status: status === 'missing' ? 'queued' : status === 'cached' ? 'ready' : status,
          };
        }),
      },
    dispose() {
      lifetime.abort(new Error('The Zarr reader has been disposed.'));
      lastView = undefined;
      debug = undefined;

      if (ownsSource) {
        source.dispose();
      }
    },
  };
}
