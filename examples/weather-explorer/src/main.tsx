import { Button } from '@deck.gl-voxel/example-ui/components/button';
import { Card, CardContent, CardFooter } from '@deck.gl-voxel/example-ui/components/card';
import { Checkbox } from '@deck.gl-voxel/example-ui/components/checkbox';
import { HoverTooltip } from '@deck.gl-voxel/example-ui/components/hover-tooltip';
import { Label } from '@deck.gl-voxel/example-ui/components/label';
import {
  NativeSelect,
  NativeSelectOption,
} from '@deck.gl-voxel/example-ui/components/native-select';
import { Slider } from '@deck.gl-voxel/example-ui/components/slider';
import { Spinner } from '@deck.gl-voxel/example-ui/components/spinner';
import type { NormalizedClipBounds } from 'deck.gl-voxel';
import { SliceIcon } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { type Dataset, type DatasetId, datasets } from './datasets.js';
import { ForecastRunControls } from './forecast-run-controls.js';
import type { ForecastRun } from './forecast-runs.js';
import { registerGribberishCodec } from './gribberish.js';
import { FULL_BOUNDS } from './slice-geometry.js';
import { Slices } from './slices.js';
import { formatStackedTime } from './time-labels.js';
import { ExampleViewer, type HoverSample } from './viewer.js';
import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';

registerGribberishCodec();

const ChunkInspector = lazy(() =>
  import('@deck.gl-voxel/example-ui/inspector').then((module) => ({
    default: module.ChunkInspector,
  })),
);
const HOUR_MS = 3_600_000;

function isDatasetId(value: string | null): value is DatasetId {
  return value !== null && Object.hasOwn(datasets, value);
}

const params = new URLSearchParams(location.search);
const requested = params.get('dataset');
const initialId: DatasetId = isDatasetId(requested) ? requested : 'aifs-temperature';
const initial = datasets[initialId];
const hourFormat = new Intl.DateTimeFormat('en', {
  timeZone: 'UTC',
  timeZoneName: 'short',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** React holds control values. The viewer owns the map and releases data and GPU resources. */
function App() {
  const map = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [view, setView] = useState<ExampleViewer>();
  const [datasetId, setDatasetId] = useState<DatasetId>(initialId);
  const [frameIndex, setFrameIndex] = useState(initial.initialFrame);
  const [draftFrame, setDraftFrame] = useState<number>();
  const draggingTime = useRef(false);
  const [frameCount, setFrameCount] = useState(0);
  const [ready, setReady] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingForecastRuns, setLoadingForecastRuns] = useState(false);
  const [error, setError] = useState<Error>();
  const [forecastRunsError, setForecastRunsError] = useState<Error>();
  const [renderMode, setRenderMode] = useState<'volume' | 'isosurface' | 'cells'>(
    initial.renderMode ?? 'volume',
  );
  const [slicing, setSlicing] = useState(false);
  const [clipBounds, setClipBounds] = useState<NormalizedClipBounds>(FULL_BOUNDS);
  const [isovalue, setIsovalue] = useState((initial.valueRange[0] + initial.valueRange[1]) / 2);
  const [density, setDensity] = useState(initial.density);
  const [exaggeration, setExaggeration] = useState(initial.verticalExaggeration);
  const [revision, setRevision] = useState(0);
  const [inspector, setInspector] = useState(params.get('debug') === '1');
  const [slowRequests, setSlowRequests] = useState(params.get('slow') === '1');
  const [hover, setHover] = useState<HoverSample>();
  const [forecastRun, setForecastRun] = useState<ForecastRun>();
  const baseDataset = datasets[datasetId];
  const dataset = useMemo<Dataset>(() => {
    if (!forecastRun || !baseDataset.forecastRuns) {
      return baseDataset;
    }

    return {
      ...baseDataset,
      ...(baseDataset.stackedTime
        ? { stackedTime: { ...baseDataset.stackedTime, startTime: forecastRun.time } }
        : { firstTime: forecastRun.time }),
    };
  }, [baseDataset, forecastRun]);
  const callbacks = useMemo(
    () => ({
      onSource: (count: number) => {
        setFrameCount(count);
        setFrameIndex((index) => Math.min(index, count - 1));
      },
      onLoad: () => setReady(true),
      onLoading: (busy: boolean) => {
        setLoading(busy);

        if (busy) {
          setError(undefined);
        }
      },
      onError: (failure: Error) => {
        setError(failure);
        setLoading(false);
      },
      onHover: setHover,
    }),
    [],
  );

  useEffect(() => {
    const mapElement = map.current;
    const volumeCanvas = canvas.current;

    if (!mapElement || !volumeCanvas) {
      return;
    }

    if (!('gpu' in navigator)) {
      setError(new Error('Open this example in a browser with WebGPU enabled'));
      setLoading(false);
      return;
    }

    let instance: ExampleViewer;

    try {
      instance = new ExampleViewer(mapElement, volumeCanvas, callbacks);
    } catch (failure) {
      setError(failure instanceof Error ? failure : new Error(String(failure)));
      setLoading(false);
      return;
    }

    setView(instance);

    return () => instance.dispose();
  }, [callbacks]);

  const settings = useMemo(
    () => ({
      dataset,
      ...(forecastRun && { forecastRunIndex: forecastRun.index }),
      frameIndex,
      renderMode,
      isovalue,
      density,
      exaggeration,
      revision,
      slowRequests,
      clipBounds,
      slicing,
    }),
    [
      dataset,
      forecastRun,
      frameIndex,
      renderMode,
      isovalue,
      density,
      exaggeration,
      revision,
      slowRequests,
      clipBounds,
      slicing,
    ],
  );

  useEffect(() => {
    view?.update(settings);
  }, [view, settings]);

  function selectForecastRun(run: ForecastRun): void {
    if (run.time === (dataset.stackedTime?.startTime ?? dataset.firstTime)) {
      return;
    }

    setLoading(true);
    setReady(false);
    setError(undefined);
    setHover(undefined);
    setSlicing(false);
    setClipBounds(FULL_BOUNDS);
    setForecastRun(run);
  }

  function selectDataset(id: DatasetId): void {
    if (id === datasetId) {
      return;
    }

    const next = datasets[id];

    setReady(false);
    setLoading(true);
    setLoadingForecastRuns(false);
    setError(undefined);
    setForecastRunsError(undefined);
    setHover(undefined);
    setDraftFrame(undefined);
    draggingTime.current = false;
    setFrameCount(0);
    setDatasetId(id);
    setForecastRun(undefined);
    setRenderMode(next.renderMode ?? 'volume');
    setSlicing(false);
    setClipBounds(FULL_BOUNDS);
    setFrameIndex(next.initialFrame);
    setDensity(next.density);
    setExaggeration(next.verticalExaggeration);
    setIsovalue((next.valueRange[0] + next.valueRange[1]) / 2);
  }

  function seek(index: number): void {
    setDraftFrame(undefined);

    if (index !== frameIndex) {
      setLoading(true);
      setFrameIndex(index);
    }
  }

  const reload = useCallback((): void => {
    setReady(false);
    setLoading(true);
    setLoadingForecastRuns(false);
    setError(undefined);
    setForecastRunsError(undefined);
    setRevision((value) => value + 1);
  }, []);

  const closeInspector = useCallback((): void => {
    setInspector(false);
    requestAnimationFrame(() => document.getElementById('show-inspector')?.focus());
  }, []);

  const inspectorRequestControls = useMemo(
    () => ({
      enabled: slowRequests,
      onChange: (enabled: boolean) => {
        setSlowRequests(enabled);
        reload();
      },
    }),
    [slowRequests, reload],
  );

  const finishSlicing = useCallback((): void => {
    setSlicing(false);
    requestAnimationFrame(() => document.getElementById('enable-slicing')?.focus());
  }, []);

  useEffect(() => {
    if (!slicing) {
      return;
    }

    const finish = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        finishSlicing();
      }
    };

    window.addEventListener('keydown', finish);

    return () => window.removeEventListener('keydown', finish);
  }, [slicing, finishSlicing]);

  const shownFrame = draftFrame ?? frameIndex;
  const time =
    dataset.firstTime !== undefined && dataset.stepHours !== undefined
      ? hourFormat.format(dataset.firstTime + shownFrame * dataset.stepHours * HOUR_MS)
      : `Frame ${shownFrame + 1}${frameCount ? ` of ${frameCount}` : ''}`;
  const sourceKey = `${datasetId}-${forecastRun?.index ?? 'default'}-${revision}`;
  const busy = loading || loadingForecastRuns;
  const statusError = error ?? forecastRunsError;

  return (
    <main>
      <section ref={map} id="map" aria-label="Data map" />
      <canvas
        ref={canvas}
        id="volume"
        aria-label="3D data. Drag to pan, right-drag to rotate, scroll to zoom."
        tabIndex={0}
      />
      {slicing && view ? (
        <Slices
          key={sourceKey}
          view={view}
          verticalLabel={dataset.stackedTime ? 'Forecast time' : 'Elevation'}
          bounds={clipBounds}
          onChange={setClipBounds}
          onExit={finishSlicing}
        />
      ) : null}
      <Card
        id="controls"
        data-state={busy ? 'loading' : 'ready'}
        className={`fixed top-4 left-4 z-20 max-h-[calc(100dvh-2rem)] w-96 max-w-[calc(100vw-2rem)] gap-5 overflow-y-auto rounded-xl bg-card/80 py-5 backdrop-blur-xl ${inspector || slicing ? 'max-sm:hidden' : ''}`}
        role="region"
        aria-label="Visualization controls"
      >
        <CardContent className="grid gap-7 px-5">
          <div className="grid gap-4">
            <div className="grid gap-2 [&_[data-slot=native-select-wrapper]]:w-full">
              {/* Reserve the row so loading text never moves the fields below it. */}
              <div className="flex h-8 items-center justify-between gap-3">
                <Label htmlFor="dataset">Dataset</Label>
                <p
                  id="status"
                  role="status"
                  className={`flex h-8 min-w-0 flex-1 items-center justify-end gap-2 text-sm leading-4 font-medium ${statusError ? 'text-destructive' : 'text-foreground'}`}
                >
                  <span className="size-5 shrink-0" aria-hidden="true">
                    {busy ? (
                      <Spinner className="size-5 motion-reduce:[animation-duration:6s]" />
                    ) : null}
                  </span>
                  <span
                    className="line-clamp-2 min-w-0 break-words text-right"
                    title={statusError?.message}
                  >
                    {statusError?.message ??
                      (busy ? (ready && !loadingForecastRuns ? 'Loading view…' : 'Loading…') : '')}
                  </span>
                </p>
              </div>
              <NativeSelect
                id="dataset"
                value={datasetId}
                onChange={(event) => {
                  const id = event.target.value;
                  if (isDatasetId(id)) {
                    selectDataset(id);
                  }
                }}
              >
                {Object.entries(datasets).map(([id, entry]) => (
                  <NativeSelectOption key={id} value={id}>
                    {entry.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            {baseDataset.forecastRuns && view ? (
              <ForecastRunControls
                key={`${datasetId}-${revision}`}
                dataset={baseDataset}
                view={view}
                value={dataset.stackedTime?.startTime ?? dataset.firstTime}
                onChange={selectForecastRun}
                onLoadingChange={setLoadingForecastRuns}
                onError={setForecastRunsError}
              />
            ) : null}
            {dataset.stackedTime ? (
              <div className="grid gap-1 text-xs text-muted-foreground" id="stacked-time">
                <span className="font-medium text-foreground">
                  Forecast time along Z ({dataset.stackedTime.stepHours}-hour steps)
                </span>
                <span>{formatStackedTime(dataset.stackedTime, 0)}</span>
                <span>
                  to{' '}
                  {formatStackedTime(
                    dataset.stackedTime,
                    (dataset.stackedTime.count - 1) * dataset.stackedTime.spacingMeters,
                  )}
                </span>
              </div>
            ) : null}
            {frameCount > 1 ? (
              <div className="grid gap-3">
                <div className="flex items-center justify-between gap-3">
                  <Label htmlFor="hour">Time</Label>
                  <output id="time" className="text-xs tabular-nums">
                    {time}
                  </output>
                </div>
                <Slider
                  id="hour"
                  aria-label="Time"
                  aria-valuetext={time}
                  value={[Math.min(shownFrame, Math.max(0, frameCount - 1))]}
                  min={0}
                  max={Math.max(0, frameCount - 1)}
                  step={1}
                  disabled={!ready || frameCount < 2}
                  onPointerDownCapture={() => {
                    draggingTime.current = true;
                  }}
                  onPointerUpCapture={() => {
                    draggingTime.current = false;
                  }}
                  onPointerCancel={() => {
                    draggingTime.current = false;
                    setDraftFrame(undefined);
                  }}
                  onValueChange={(values) => {
                    const value = values[0];

                    if (value !== undefined) {
                      if (draggingTime.current) {
                        setDraftFrame(value);
                      } else {
                        seek(value);
                      }
                    }
                  }}
                  onValueCommit={(values) => {
                    draggingTime.current = false;
                    const value = values[0];

                    if (value !== undefined) {
                      seek(value);
                    }
                  }}
                />
              </div>
            ) : ready && !dataset.stackedTime ? (
              <p className="text-xs text-muted-foreground">Static dataset</p>
            ) : null}
          </div>
          <div className="grid gap-5">
            <div className="flex flex-wrap items-end gap-3">
              <div className="grid min-w-36 flex-1 gap-2 [&_[data-slot=native-select-wrapper]]:w-full">
                <Label htmlFor="render-mode">Render mode</Label>
                <NativeSelect
                  id="render-mode"
                  value={renderMode}
                  onChange={(event) =>
                    setRenderMode(
                      event.target.value === 'cells'
                        ? 'cells'
                        : event.target.value === 'isosurface'
                          ? 'isosurface'
                          : 'volume',
                    )
                  }
                >
                  <NativeSelectOption value="volume">Volume</NativeSelectOption>
                  {dataset.showCells !== false ? (
                    <NativeSelectOption value="cells">Cells</NativeSelectOption>
                  ) : null}
                  {dataset.showIsosurface !== false ? (
                    <NativeSelectOption value="isosurface">Isosurface</NativeSelectOption>
                  ) : null}
                </NativeSelect>
              </div>
              <div className="flex items-center gap-1">
                <Button
                  id="enable-slicing"
                  className="pointer-coarse:min-h-12"
                  variant={slicing ? 'default' : 'outline'}
                  aria-pressed={slicing}
                  disabled={!ready}
                  onClick={() => setSlicing((enabled) => !enabled)}
                >
                  <SliceIcon aria-hidden="true" />
                  Slice
                </Button>
                {dataset.subsurface ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="pointer-coarse:min-h-12"
                    onClick={() => view?.resetView()}
                  >
                    Reset view
                  </Button>
                ) : null}
              </div>
            </div>
            {renderMode === 'isosurface' ? (
              <div id="isovalue-control" className="grid gap-3">
                <div className="flex items-center justify-between gap-3">
                  <Label htmlFor="isovalue">Isovalue</Label>
                  <output
                    id="isovalue-value"
                    className="text-xs text-muted-foreground tabular-nums"
                  >
                    {dataset.formatValue(isovalue)}
                  </output>
                </div>
                <Slider
                  id="isovalue"
                  aria-label="Isovalue"
                  aria-valuetext={dataset.formatValue(isovalue)}
                  value={[isovalue]}
                  min={dataset.valueRange[0]}
                  max={dataset.valueRange[1]}
                  step={dataset.isovalueStep}
                  onValueChange={(values) => {
                    const value = values[0];

                    if (value !== undefined) {
                      setIsovalue(value);
                    }
                  }}
                />
              </div>
            ) : null}
            <div className="grid gap-3">
              <div className="flex items-center justify-between">
                <Label htmlFor="density">Density</Label>
                <output id="density-value" className="text-xs text-muted-foreground tabular-nums">
                  {density.toFixed(1)}×
                </output>
              </div>
              <Slider
                id="density"
                aria-label="Density"
                aria-valuetext={`${density.toFixed(1)}×`}
                min={0}
                max={4}
                step={0.1}
                value={[density]}
                disabled={renderMode !== 'volume'}
                onValueChange={(values) => {
                  const value = values[0];

                  if (value !== undefined) {
                    setDensity(value);
                  }
                }}
              />
            </div>
            <div className="grid gap-3">
              <div className="flex items-center justify-between">
                <Label htmlFor="exaggeration">
                  {dataset.stackedTime ? 'Stack spacing' : 'Exaggeration'}
                </Label>
                <output
                  id="exaggeration-value"
                  className="text-xs text-muted-foreground tabular-nums"
                >
                  {exaggeration}×
                </output>
              </div>
              <Slider
                id="exaggeration"
                aria-label={dataset.stackedTime ? 'Stack spacing' : 'Exaggeration'}
                aria-valuetext={`${exaggeration}×`}
                min={1}
                max={
                  dataset.maxVerticalExaggeration ?? Math.max(100, dataset.verticalExaggeration * 2)
                }
                step={dataset.verticalExaggeration > 100 ? 50 : 1}
                value={[exaggeration]}
                onValueChange={(values) => {
                  const value = values[0];

                  if (value !== undefined) {
                    setExaggeration(value);
                  }
                }}
              />
            </div>
          </div>
        </CardContent>
        <CardFooter className="grid gap-3 px-5 text-xs text-muted-foreground">
          <Label className="text-xs text-muted-foreground">
            <Checkbox
              id="show-inspector"
              checked={inspector}
              onCheckedChange={(value) => setInspector(value === true)}
            />
            Chunk inspector
          </Label>
          <div className="grid gap-1">
            <p id="credit" className="text-pretty leading-relaxed">
              {dataset.credit}
            </p>
            <Button
              variant="link"
              size="sm"
              asChild
              className="h-auto w-fit justify-start p-0 text-xs"
            >
              <a
                id="source"
                href={dataset.documentationUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                Dataset source
              </a>
            </Button>
          </div>
        </CardFooter>
      </Card>
      {inspector && view ? (
        <Suspense
          fallback={
            <Spinner
              className="fixed top-4 right-4 z-30 text-muted-foreground"
              aria-label="Loading inspector"
            />
          }
        >
          <ChunkInspector
            key={sourceKey}
            view={view}
            onClose={closeInspector}
            onReload={reload}
            slowRequests={inspectorRequestControls}
          />
        </Suspense>
      ) : null}
      {hover ? (
        <HoverTooltip x={hover.x} y={hover.y}>
          {hover.text}
        </HoverTooltip>
      ) : null}
    </main>
  );
}

const element =
  document.getElementById('root') ?? document.body.appendChild(document.createElement('div'));

element.id = 'root';

const root = createRoot(element);

root.render(<App />);

const pagehide = (event: PageTransitionEvent): void => {
  if (!event.persisted) {
    root.unmount();
  }
};

window.addEventListener('pagehide', pagehide);
import.meta.hot?.dispose(() => {
  window.removeEventListener('pagehide', pagehide);
  root.unmount();
});
