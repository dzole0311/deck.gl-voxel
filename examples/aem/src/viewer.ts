import { Deck, type Layer, MapView, type MapViewState, type Viewport } from '@deck.gl/core';
import type { ChunkInspectorView } from '@deck.gl-voxel/example-ui';
import { webgpuAdapter } from '@luma.gl/webgpu';
import { Matrix4, Vector4 } from '@math.gl/core';
import { lngLatToWorld, unitsPerMeter } from '@math.gl/web-mercator';
import {
  type CellClipBounds,
  type CellHit,
  type CellMesh,
  displayElevation,
  getCellMeshBounds,
  getCellPickingRay,
  pickCellCollection,
  type Vector3,
  type VoxelGeometry,
} from 'deck.gl-voxel';
import {
  discoverZarrFields,
  type GridReader,
  type GridViewReader,
  openZarrGridReader,
  openZarrStore,
  SourceChunkCache,
  type VoxelDebugChunk,
  type ZarrCellDisplay,
  ZarrVoxelLayer,
} from 'deck.gl-voxel-zarr';
import { Map as MapLibreMap, setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import { withByteCaching, withRangeCoalescing } from 'zarrita';
import type { BoreholeLog } from './borehole.js';

/** Twenty-times display stretch makes thin underground layers easier to inspect. Source heights stay unchanged. */
export const EXAGGERATION = 20;
// All survey fields share this 128 MiB decoded cache. Prepared meshes and GPU
// buffers use separate memory. This is an example budget rather than a source requirement.
const DECODED_CACHE_BYTES = 128 * 1024 * 1024;

/**
 * Keeps the missing-key history from growing during long navigation sessions.
 * Only key strings are stored. When this limit is reached, the oldest key is
 * removed to make room for a new one.
 */
const MAX_MISSING_KEYS = 4096;

/** One discovered survey field and its shared source reader. */
export interface AemField {
  readonly path: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly reader: GridReader;
}

/** Foreground field loading and retained decoded source bytes. */
export interface AemStats {
  readonly loadingFields: number;
  readonly cacheBytes: number;
}

interface DisplayedCells {
  readonly field: AemField;
  readonly mesh: CellMesh;
  readonly source: ZarrCellDisplay;
  readonly bounds: readonly [number, number, number, number, number, number];
}
/** CSS-pixel hit radii give mouse and touch wider targets while keeping the drawn lines thin. */
const BOREHOLE_PICK_RADIUS = { mouse: 12, touch: 22 } as const;

/** Converts a displayed geographic point with the same latitude-dependent height units as the cell renderer. */
function contextCommon(position: readonly [number, number, number]): [number, number, number] {
  const xy = lngLatToWorld([position[0], position[1]]);

  return [xy[0] ?? 0, xy[1] ?? 0, position[2] * unitsPerMeter(position[1])];
}

function isPosition(value: unknown): value is [number, number, number] {
  return Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
}

type ScreenPoint = readonly [number, number, number];

/**
 * Clips before the perspective divide so lines behind the camera cannot create false click targets.
 * Keeps all four clip coordinates until clipping is complete, then returns CSS XY and camera depth in [-1, 1].
 */
function projectContextSegment(
  source: readonly [number, number, number],
  target: readonly [number, number, number],
  matrix: Matrix4,
  viewport: Viewport,
): readonly [ScreenPoint, ScreenPoint] | undefined {
  const a = new Vector4(...contextCommon(source), 1);
  const b = new Vector4(...contextCommon(target), 1);
  matrix.transform(a, a);
  matrix.transform(b, b);

  if (![...a, ...b].every(Number.isFinite)) {
    return undefined;
  }

  const planes: readonly (readonly [number, number])[] = [
    [a.w + a.x, b.w + b.x],
    [a.w - a.x, b.w - b.x],
    [a.w + a.y, b.w + b.y],
    [a.w - a.y, b.w - b.y],
    [a.w + a.z, b.w + b.z],
    [a.w - a.z, b.w - b.z],
  ];
  let start = 0;
  let end = 1;
  const clipTolerance = Number.EPSILON * 8 * Math.max(1, Math.abs(a.w), Math.abs(b.w));

  for (const [rawFrom, rawTo] of planes) {
    const from = Math.abs(rawFrom) <= clipTolerance ? 0 : rawFrom;
    const to = Math.abs(rawTo) <= clipTolerance ? 0 : rawTo;

    if (from < 0 && to < 0) {
      return undefined;
    }

    if (from < 0) {
      start = Math.max(start, from / (from - to));
    } else if (to < 0) {
      end = Math.min(end, from / (from - to));
    }
  }

  if (start > end) {
    return undefined;
  }

  const project = (fraction: number): ScreenPoint | undefined => {
    const point = new Vector4(a).lerp(b, fraction);

    return point.w > 0
      ? [
          ((point.x / point.w + 1) * viewport.width) / 2,
          ((1 - point.y / point.w) * viewport.height) / 2,
          point.z / point.w,
        ]
      : undefined;
  };
  const first = project(start);
  const last = project(end);

  return first && last ? [first, last] : undefined;
}

export const SOURCE_URL: string =
  import.meta.env.VITE_AEM_ZARR_URL ||
  'https://data.source.coop/developmentseed/california-dwr-aem-geozarr/dwr-2026-11-23-v4/aem.zarr/';
export const INITIAL_VIEW: MapViewState = {
  longitude: -119.55,
  latitude: 36.5,
  zoom: 10.8,
  pitch: 62,
  bearing: -25,
  position: [0, 0, 0],
  minPitch: 0,
  maxPitch: 175,
  minZoom: 1,
  maxZoom: 18,
};

export type Hover = { readonly x: number; readonly y: number } & (
  { readonly hit: CellHit; readonly display: DisplayedCells } | { readonly text: string }
);

interface AemViewerOptions {
  readonly source: string;
  readonly palette: Uint8Array;
  readonly onHover: (value: Hover | undefined) => void;
  readonly onError: (error: Error) => void;
  readonly onBoreholeClick: (borehole: BoreholeLog) => void;
  readonly onSourceLoad: (fields: readonly AemField[]) => void;
  readonly onSourceUpdate: (stats: AemStats) => void;
}

/** Owns the camera and basemap. Existing ZarrVoxelLayer instances load the survey fields. */
export class AemViewer implements ChunkInspectorView {
  readonly deck: Deck<MapView>;
  private readonly map: MapLibreMap;
  private readonly listeners = new Set<() => void>();
  private readonly cache = new SourceChunkCache({ maxBytes: DECODED_CACHE_BYTES, maxRequests: 6 });
  private sources: readonly AemField[] = [];
  private readonly layerViews = new Map<string, ZarrVoxelLayer>();
  private readonly meshBounds = new WeakMap<
    CellMesh,
    readonly [number, number, number, number, number, number]
  >();
  private readonly views = new Map<string, GridViewReader>();
  private readonly displayed = new Map<string, readonly DisplayedCells[]>();
  private readonly loading = new Set<string>();
  private view: MapViewState = INITIAL_VIEW;
  private visibleBins = 0xffffffff;
  private hoveredCell: { readonly x: number; readonly y: number } | undefined;
  private cellsVisible = true;
  private clipBounds: CellClipBounds | undefined;
  private readonly inspectorReader = {
    getDebugState: () => this.debugState(),
  };
  private selectedFields: ReadonlySet<string> | undefined;
  private disposed = false;
  private contextLayers: readonly Layer[] = [];
  private boreholes = new Map<string, BoreholeLog>();
  private contextVisible = true;
  private mapCamera = '';
  private readonly lifetime = new AbortController();

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly options: AemViewerOptions,
  ) {
    const { onHover, onError } = options;
    setWorkerUrl(workerUrl);
    this.map = new MapLibreMap({
      container: 'map',
      style: 'https://tiles.openfreemap.org/styles/positron',
      center: [INITIAL_VIEW.longitude, INITIAL_VIEW.latitude],
      zoom: INITIAL_VIEW.zoom,
      pitch: INITIAL_VIEW.pitch ?? 0,
      maxPitch: 175,
      transformCameraUpdate: this.basemapCameraUpdate,
      bearing: INITIAL_VIEW.bearing ?? 0,
      centerClampedToGround: false,
      interactive: false,
      attributionControl: { compact: true },
      renderWorldCopies: false,
      // Deck owns the view. MapLibre must not shift its center when one world
      // becomes smaller than the viewport at low zoom.
      transformConstrain: (center, zoom) => ({ center, zoom }),
    });
    this.map.setCenterElevation(INITIAL_VIEW.position?.[2] ?? 0);
    this.map.on('error', (event) => this.options.onError(new Error(event.error.message)));

    try {
      this.deck = new Deck({
        canvas,
        views: new MapView({ repeat: false, nearZMultiplier: 0.02, farZMultiplier: 4 }),
        viewState: this.view,
        controller: { keyboard: true },
        useDevicePixels: 1,
        deviceProps: {
          type: 'webgpu',
          adapters: [webgpuAdapter],
          createCanvasContext: { alphaMode: 'premultiplied' },
          onError,
        },
        onError,
        onViewStateChange: ({ viewState }) => {
          if ('longitude' in viewState && 'latitude' in viewState) {
            this.setView(viewState);
          }
        },
        onLoad: () => {
          this.syncBackdrop();
          void this.openSource();
        },
        onHover: ({ x, y, object }) => {
          if (document.elementFromPoint(x, y) !== this.canvas) {
            this.clearHover();

            return;
          }

          const hit = this.pick(x, y);

          if (
            object &&
            typeof object === 'object' &&
            'tooltip' in object &&
            typeof object.tooltip === 'string' &&
            'source' in object &&
            'target' in object &&
            isPosition(object.source) &&
            isPosition(object.target) &&
            this.contextInFront(object.source, object.target, [x, y], hit?.hit)
          ) {
            this.hoveredCell = undefined;
            onHover({ x, y, text: object.tooltip });

            return;
          }

          this.hoveredCell = hit ? { x, y } : undefined;
          onHover(hit ? { x, y, ...hit } : undefined);
        },
        onClick: ({ x, y }, event) => {
          if (document.elementFromPoint(x, y) !== this.canvas) {
            return;
          }

          const radius =
            event.pointerType === 'touch' ? BOREHOLE_PICK_RADIUS.touch : BOREHOLE_PICK_RADIUS.mouse;
          const borehole = this.pickBorehole(x, y, radius);

          if (borehole) {
            this.clearHover();
            this.options.onBoreholeClick(borehole);
          }
        },
      });
    } catch (failure) {
      this.lifetime.abort();
      this.map.remove();

      throw failure;
    }

    canvas.addEventListener('contextmenu', (event) => event.preventDefault(), {
      signal: this.lifetime.signal,
    });
    canvas.addEventListener('pointerleave', this.clearHover, { signal: this.lifetime.signal });
  }

  /**
   * Opens survey fields through the shared reader. Zarrita combines nearby reads
   * from the same shard. Missing keys are remembered so empty regions are not
   * requested again after decoded chunks leave the cache. This is safe because
   * the published data version does not change. Successful chunks use the shared
   * decoded cache.
   */
  private async openSource(): Promise<void> {
    try {
      const signal = this.lifetime.signal;
      const missingKeys = new Set<string>();
      const store = withByteCaching(
        withRangeCoalescing(await openZarrStore(this.options.source, { signal, retry: true })),
        {
          cache: {
            has: (key) => missingKeys.has(key),
            get: () => undefined,
            set(key, bytes) {
              if (bytes !== undefined) {
                return;
              }

              missingKeys.add(key);

              if (missingKeys.size > MAX_MISSING_KEYS) {
                const oldest = missingKeys.values().next().value;

                if (oldest !== undefined) {
                  missingKeys.delete(oldest);
                }
              }
            },
          },
        },
      );
      const nodes = await discoverZarrFields(store, { path: 'coarse_fraction', signal });
      const fields: AemField[] = [];

      // Open one field at a time to keep startup metadata requests small.
      for (const node of [...nodes].sort((left, right) => left.path.localeCompare(right.path))) {
        signal.throwIfAborted();
        const path = node.path;
        const reader = await openZarrGridReader(node.store, {
          field: path,
          adaptive: true,
          verticalCoordinates: `${path}/z`,
          validity: `${path}/validity`,
          groundElevation: `${path}/ground_elevation`,
          cache: this.cache,
          signal,
        });
        fields.push({ path, attributes: node.attrs, reader });
        // Retain every successfully opened reader so cancellation also releases partial startup.
        this.sources = fields;
      }

      // Resolve small height axes for every field before scalar jobs compete.
      // Camera priorities can then compare regions across surveys instead of
      // favoring whichever field's coordinate request happened to finish first.
      await Promise.all(
        fields.map(({ reader }) =>
          reader.describe(0, signal, {
            region: { start: [0, 0, 0], end: [1, 1, reader.dimensions[2]] },
          }),
        ),
      );

      signal.throwIfAborted();
      this.options.onSourceLoad(fields);
      this.render();
      this.notify();
    } catch (failure) {
      if (!this.disposed) {
        this.options.onError(failure instanceof Error ? failure : new Error(String(failure)));
      }
    }
  }

  /** Current display meshes are reused for picking without another data read. */
  getDisplayedCells(): readonly DisplayedCells[] {
    return this.sources.flatMap((field) =>
      !this.selectedFields || this.selectedFields.has(field.path)
        ? (this.displayed.get(field.path) ?? [])
        : [],
    );
  }

  /** Loading fields and decoded source bytes for the visible survey selection. */
  getStats(): AemStats {
    const active = this.sources.filter(
      (field) => !this.selectedFields || this.selectedFields.has(field.path),
    );

    return {
      loadingFields: this.cellsVisible
        ? active.filter((field) => this.loading.has(field.path)).length
        : 0,
      cacheBytes: this.cache.byteLength,
    };
  }

  private notifySourceUpdate(): void {
    if (this.disposed) {
      return;
    }

    this.options.onSourceUpdate(this.getStats());
    this.notify();
  }

  /** Changes displayed categories without invalidating useful pending source reads. */
  setCategories(mask: number): void {
    this.visibleBins = mask;
    this.render();
  }

  /** Pauses source reads while hiding cell drawing and picking. Cached data stays available. */
  setCellsVisible(visible: boolean): void {
    this.cellsVisible = visible;

    if (!visible) {
      this.loading.clear();
    }

    this.render();
  }

  /** Applies shared common-XY, physical-meter-Z slicing bounds to drawing, picking and inspector outlines. */
  setClipBounds(bounds: CellClipBounds | undefined): void {
    if (
      bounds &&
      (bounds.some(Number.isNaN) ||
        bounds[0] > bounds[3] ||
        bounds[1] > bounds[4] ||
        bounds[2] > bounds[5])
    ) {
      throw new Error(
        'Cell clip bounds require ordered common XY and physical Z bounds without NaN.',
      );
    }

    this.clipBounds = bounds ? [...bounds] : undefined;
    this.render();
    this.notify();
  }

  /** Applies the selected field set, recomputing deterministic native overlap ownership. */
  setFields(fields: ReadonlySet<string>): void {
    this.options.onHover(undefined);
    this.selectedFields = new Set(fields);

    for (const path of this.displayed.keys()) {
      if (!fields.has(path)) {
        this.displayed.delete(path);
        this.views.delete(path);
        this.loading.delete(path);
      }
    }

    this.render();
    this.notifySourceUpdate();
  }

  /** Shows or hides the light basemap behind the cells without adding a depth plane. */
  setContextVisible(visible: boolean): void {
    this.contextVisible = visible;
    this.syncBackdrop();
  }

  /** Replaces optional flight and borehole layers without changing the cell data. */
  setContextLayers(layers: readonly Layer[], boreholes: readonly BoreholeLog[] = []): void {
    this.contextLayers = layers;
    this.boreholes = new Map(boreholes.map((borehole) => [borehole.id, borehole]));
    this.render();
  }

  /** Captures loaded ground elevations for geographic context points without requesting data. */
  groundSampler(): (longitude: number, latitude: number) => number | undefined {
    const cells = this.getDisplayedCells();

    return (longitude, latitude) => {
      const point = lngLatToWorld([longitude, latitude]);

      for (const { mesh } of cells) {
        const grid = mesh.grid;
        const x = Math.floor(((point[0] ?? 0) - grid.origin[0]) / grid.spacing[0]);
        const y = Math.floor(((point[1] ?? 0) - grid.origin[1]) / grid.spacing[1]);

        if (x >= 0 && x < grid.dimensions[0] && y >= 0 && y < grid.dimensions[1]) {
          const ground = grid.ground[x + grid.dimensions[0] * y];

          if (Number.isFinite(ground)) {
            return ground;
          }
        }
      }

      return undefined;
    };
  }

  /** Current camera, also used by browser verification. */
  getView(): MapViewState {
    return this.view;
  }

  /** Sets an explicit geographic view, supporting positions below ground and pitches past the horizon. */
  setView(view: MapViewState): void {
    this.clearHover();
    this.view = { ...view };
    this.deck.setProps({ viewState: this.view });
    this.syncBackdrop();
    this.notify();
  }

  /**
   * Keeps both cameras aligned when exploring below the map surface.
   * MapLibre normally raises an underground camera. Restore the requested angles and zoom through its
   * public callback, without returning elevation, which would apply that ground check a second time.
   */
  private readonly basemapCameraUpdate = () => ({
    zoom: this.view.zoom,
    pitch: this.view.pitch ?? 0,
    bearing: this.view.bearing ?? 0,
  });

  /** Leaves the light basemap behind the opaque cells, including its native underground labels. */
  private syncBackdrop(): void {
    this.map.getContainer().style.opacity = this.contextVisible ? '1' : '0';

    if (!this.contextVisible) {
      return;
    }

    const view = this.view,
      key = [
        view.longitude,
        view.latitude,
        view.zoom,
        view.bearing,
        view.pitch,
        view.position?.[2],
      ].join(',');

    if (key === this.mapCamera) {
      return;
    }

    this.mapCamera = key;
    this.map.jumpTo({
      center: [view.longitude, view.latitude],
      zoom: view.zoom,
      bearing: view.bearing ?? 0,
      pitch: view.pitch ?? 0,
      elevation: view.position?.[2] ?? 0,
    });
  }

  private render(): void {
    if (this.disposed) {
      return;
    }

    if (!this.hoveredCell) {
      this.options.onHover(undefined);
    }

    this.deck.setProps({
      layers: [
        ...this.sources
          .filter((field) => !this.selectedFields || this.selectedFields.has(field.path))
          .map((field, index, selected) => {
            const layer = new ZarrVoxelLayer({
              id: `aem-${field.path}`,
              source: field.reader,
              excludeSources: selected.slice(0, index).map((owner) => owner.reader),
              renderMode: 'cells',
              palette: this.options.palette,
              valueRange: [0, 1],
              exaggeration: EXAGGERATION,
              visibleBins: this.visibleBins,
              coordinateSystem: 'cartesian',
              visible: this.cellsVisible,
              pickable: false,
              onSourceLoad: (reader) => this.views.set(field.path, reader),
              onLoadStateChange: (loading) => {
                if (loading) {
                  this.loading.add(field.path);
                } else {
                  this.loading.delete(field.path);
                }

                this.notifySourceUpdate();
              },
              onCellsUpdate: (cells) => {
                this.displayed.set(
                  field.path,
                  cells
                    .filter(({ mesh }) => mesh.count > 0)
                    .map((source) => {
                      let bounds = this.meshBounds.get(source.mesh);

                      if (!bounds) {
                        bounds = getCellMeshBounds(source.mesh, EXAGGERATION);
                        this.meshBounds.set(source.mesh, bounds);
                      }

                      return { mesh: source.mesh, source, field, bounds };
                    }),
                );
                this.refreshCellHover();
                this.notifySourceUpdate();
              },
              onError: (error) => {
                this.options.onError(error);

                return true;
              },
              ...(this.clipBounds && { physicalClipBounds: this.clipBounds }),
            });

            this.layerViews.set(field.path, layer);

            return layer;
          }),
        ...this.contextLayers,
      ],
    });
    this.refreshCellHover();
  }

  private readonly clearHover = (): void => {
    this.hoveredCell = undefined;
    this.options.onHover(undefined);
  };

  /** Rechecks the displayed cells after refinement while keeping a stationary pointer tooltip visible. */
  private refreshCellHover(): void {
    const point = this.hoveredCell;

    if (!point) {
      return;
    }

    if (document.elementFromPoint(point.x, point.y) !== this.canvas) {
      this.clearHover();

      return;
    }

    const hit = this.pick(point.x, point.y);
    this.options.onHover(hit ? { ...point, ...hit } : undefined);
  }

  /** Finds the same native column and stored value that the opaque renderer displays. */
  pick(x: number, y: number): { hit: CellHit; display: DisplayedCells } | undefined {
    if (!this.cellsVisible) {
      return undefined;
    }

    const viewport = this.viewport();

    if (!viewport) {
      return undefined;
    }

    const ray = getCellPickingRay(viewport, [x, y]);

    if (!ray) {
      return undefined;
    }

    const nearest = pickCellCollection(
      this.getDisplayedCells(),
      ray,
      EXAGGERATION,
      this.visibleBins,
      this.clipBounds,
    );

    return nearest ? { hit: nearest.hit, display: nearest.item } : undefined;
  }

  private viewport(): Viewport | undefined {
    return this.deck.isInitialized ? this.deck.getViewports()[0] : undefined;
  }

  /** Selects nearby visible intervals without widening their lines or relying on an exact GPU hit. */
  private pickBorehole(x: number, y: number, radius: number): BoreholeLog | undefined {
    const viewport = this.viewport();

    if (!viewport || !this.boreholes.size) {
      return undefined;
    }

    const matrix = new Matrix4(viewport.viewProjectionMatrix);
    const candidates: { borehole: BoreholeLog; point: ScreenPoint; distanceSquared: number }[] = [];

    for (const borehole of this.boreholes.values()) {
      const position = (depth: number): [number, number, number] => [
        borehole.longitude,
        borehole.latitude,
        displayElevation(borehole.groundElevation - depth, borehole.groundElevation, EXAGGERATION),
      ];

      for (const interval of borehole.intervals) {
        const segment = projectContextSegment(
          position(interval.top),
          position(interval.bottom),
          matrix,
          viewport,
        );

        if (!segment) {
          continue;
        }

        const [a, b] = segment;
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const lengthSquared = dx * dx + dy * dy;
        const fraction = lengthSquared
          ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / lengthSquared))
          : a[2] <= b[2]
            ? 0
            : 1;
        const point: ScreenPoint = [
          a[0] + fraction * dx,
          a[1] + fraction * dy,
          a[2] + fraction * (b[2] - a[2]),
        ];
        const distanceSquared = (x - point[0]) ** 2 + (y - point[1]) ** 2;

        if (distanceSquared <= radius * radius) {
          candidates.push({ borehole, point, distanceSquared });
        }
      }
    }

    candidates.sort((a, b) => a.distanceSquared - b.distanceSquared || a.point[2] - b.point[2]);

    for (const { borehole, point } of candidates) {
      const hit = this.pick(point[0], point[1])?.hit;
      const opaque = hit ? matrix.transformAsPoint(hit.position) : undefined;

      if (!opaque || point[2] <= (opaque[2] ?? 0) + 1e-7) {
        return borehole;
      }
    }

    return undefined;
  }

  private contextInFront(
    source: [number, number, number],
    target: [number, number, number],
    point: readonly [number, number],
    hit: CellHit | undefined,
  ): boolean {
    const viewport = this.viewport();

    if (!hit || !viewport) {
      return true;
    }

    const matrix = new Matrix4(viewport.viewProjectionMatrix),
      a = matrix.transformAsPoint(contextCommon(source)),
      b = matrix.transformAsPoint(contextCommon(target));
    const sx = (((a[0] ?? 0) + 1) * viewport.width) / 2,
      sy = ((1 - (a[1] ?? 0)) * viewport.height) / 2;
    const dx = (((b[0] ?? 0) - (a[0] ?? 0)) * viewport.width) / 2,
      dy = (((a[1] ?? 0) - (b[1] ?? 0)) * viewport.height) / 2;
    const fraction = Math.max(
      0,
      Math.min(1, ((point[0] - sx) * dx + (point[1] - sy) * dy) / (dx * dx + dy * dy || 1)),
    );
    const depth = (a[2] ?? 0) + fraction * ((b[2] ?? 0) - (a[2] ?? 0)),
      opaque = matrix.transformAsPoint(hit.position);

    return depth <= (opaque[2] ?? 0) + 1e-7;
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  /** Combines field diagnostics in common coordinates without loading anything. */
  private debugState() {
    const states = [...this.views.entries()].flatMap(([path, reader]) => {
      const state =
        (!this.selectedFields || this.selectedFields.has(path)) &&
        (this.layerViews.get(path)?.getDebugState() ?? reader.getDebugState());

      return state ? [{ path, state }] : [];
    });
    const first = states[0]?.state;

    if (!first) {
      return undefined;
    }

    const commonChunks = states.flatMap(({ path, state }) =>
      state.chunks.map((chunk): VoxelDebugChunk => {
        const common = (point: readonly number[]): Vector3 => {
          const coordinate = (axis: 0 | 1 | 2): number =>
            (state.geometry.origin?.[axis] ?? 0) +
            (point[axis] ?? 0) *
              (state.geometry.spacing?.[axis] ?? 1) *
              state.geometry.dimensions[axis];

          return [coordinate(0), coordinate(1), coordinate(2)];
        };
        const a = common(chunk.min);
        const b = common(chunk.max);

        return {
          ...chunk,
          id: `${path}:${chunk.id}`,
          min: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])],
          max: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])],
        };
      }),
    );
    const selected = commonChunks.filter((chunk) => chunk.selected);

    if (!selected.length) {
      return undefined;
    }

    // Fit the inspector to requested chunks rather than every survey's full
    // extent. Distant fields with no selected chunks must not shrink its diagram.
    const min: [number, number, number] = [Infinity, Infinity, Infinity];
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];

    for (const chunk of selected) {
      for (const axis of [0, 1, 2] as const) {
        min[axis] = Math.min(min[axis], chunk.min[axis]);
        max[axis] = Math.max(max[axis], chunk.max[axis]);
      }
    }

    const spans: Vector3 = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
    const geometry: VoxelGeometry = { dimensions: [1, 1, 1], origin: min, spacing: spans };
    const normalized = (point: Vector3): Vector3 => [
      (point[0] - min[0]) / spans[0],
      (point[1] - min[1]) / spans[1],
      (point[2] - min[2]) / spans[2],
    ];
    const chunks = commonChunks.map((chunk) => ({
      ...chunk,
      min: normalized(chunk.min),
      max: normalized(chunk.max),
    }));

    return {
      ...first,
      geometry,
      volumeToClip: this.getVolumeToClip(geometry) ?? first.volumeToClip,
      chunks,
      cacheBytes: this.cache.byteLength,
      maxCacheBytes: DECODED_CACHE_BYTES,
      reusedView: states.every(({ state }) => state.reusedView),
    };
  }

  getReader(): Pick<GridViewReader, 'getDebugState'> | undefined {
    return this.views.size ? this.inspectorReader : undefined;
  }

  /** Maps the inspector's normalized cube into its already displayed common XYZ bounds. */
  getVolumeToCommon(geometry: VoxelGeometry): readonly number[] {
    return new Matrix4()
      .translate(geometry.origin ?? [0, 0, 0])
      .scale((geometry.spacing ?? [1, 1, 1]).map((v, i) => v * (geometry.dimensions[i] ?? 1)));
  }

  /** Projects the inspector bounds through the current camera without applying another height stretch. */
  getVolumeToClip(geometry: VoxelGeometry): readonly number[] | undefined {
    const viewport = this.viewport();

    return viewport
      ? new Matrix4(viewport.viewProjectionMatrix).multiplyRight(this.getVolumeToCommon(geometry))
      : undefined;
  }

  getViewport() {
    const viewport = this.viewport(),
      bounds = this.canvas.getBoundingClientRect();

    return viewport
      ? { x: bounds.left, y: bounds.top, width: viewport.width, height: viewport.height }
      : undefined;
  }

  /** Subscribes to view or source changes. The returned function removes the listener. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);

    return () => this.listeners.delete(listener);
  }

  /** Cancels source reads and releases the shared cache plus Deck and the basemap. */
  dispose(): void {
    if (this.disposed) {
      return;
    }

    this.disposed = true;
    this.lifetime.abort();
    this.listeners.clear();
    this.boreholes.clear();

    for (const field of this.sources) {
      field.reader.dispose();
    }

    this.cache.dispose();
    this.deck.finalize();
    this.sources = [];
    this.displayed.clear();
    this.views.clear();
    this.layerViews.clear();
    this.map.remove();
  }
}
