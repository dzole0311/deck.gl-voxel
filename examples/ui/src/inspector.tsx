import type { VoxelDebugChunk, VoxelDebugState } from 'deck.gl-voxel-zarr';
import { XIcon } from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';
import { CAMERA_COLORS, drawCameraOverview } from './camera-drawing.js';
import { CHUNK_COLORS, drawChunkOutlines } from './chunk-drawing.js';
import { Button } from './components/button.js';
import { Card, CardContent, CardHeader, CardTitle } from './components/card.js';
import { Checkbox } from './components/checkbox.js';
import { Label } from './components/label.js';
import { NativeSelect, NativeSelectOption } from './components/native-select.js';
import type { ChunkInspectorView } from './types.js';

const BYTES_PER_MIB = 1024 * 1024;

// Readers can finish chunks without moving the camera. Check ten times a second
// so those changes reach the panel without forcing a redraw on every frame.
const DIAGNOSTIC_POLL_INTERVAL_MS = 100;

/** Camera and reader access supplied by the example. The inspector does not own either. */
export interface ChunkInspectorProps {
  readonly view: ChunkInspectorView;
  readonly onClose: () => void;
  readonly onReload?: () => void;
  readonly slowRequests?: {
    readonly enabled: boolean;
    readonly onChange: (enabled: boolean) => void;
  };
}

function signature(state: VoxelDebugState | undefined): string {
  if (!state) {
    return '';
  }

  const chunks = state.chunks.map((chunk) =>
    [
      chunk.id,
      chunk.status,
      chunk.selected,
      chunk.empty,
      chunk.details,
      chunk.priority,
      ...chunk.min,
      ...chunk.max,
    ].join(':'),
  );

  return [
    state.unit,
    state.frameIndex,
    state.volumeToClip.join(','),
    state.cacheBytes,
    state.maxCacheBytes,
    state.reusedView,
    chunks.join(';'),
  ].join(':');
}

/** Options depend only on IDs, so camera priorities and loading statuses can reuse their elements. */
const ChunkOptions = memo(
  function ChunkOptions({ chunks }: Pick<VoxelDebugState, 'chunks'>) {
    return chunks.map((chunk) => (
      <NativeSelectOption key={chunk.id} value={chunk.id}>
        {chunk.id}
      </NativeSelectOption>
    ));
  },
  (previous, next) =>
    previous.chunks.length === next.chunks.length &&
    previous.chunks.every((chunk, index) => chunk.id === next.chunks[index]?.id),
);

/**
 * Shows chunk diagnostics and camera overlays without owning the reader or renderer.
 * Unmounting stops polling and drawing and removes view and resize subscriptions.
 * Keep prop references stable to skip renders caused by parent updates.
 */
export const ChunkInspector = memo(function ChunkInspector({
  view,
  onClose,
  onReload,
  slowRequests,
}: ChunkInspectorProps) {
  const [state, setState] = useState<VoxelDebugState>();
  const [unsupportedReader, setUnsupportedReader] = useState(false);
  const [selectionPending, setSelectionPending] = useState(false);
  const [outlines, setOutlines] = useState(true);
  const [frozen, setFrozen] = useState(false);
  const [selected, setSelected] = useState('');
  const [cameraMode, setCameraMode] = useState<'2d' | '3d'>('3d');
  const canvas = useRef<HTMLCanvasElement>(null);
  const overview = useRef<HTMLCanvasElement>(null);
  const latest = useRef<VoxelDebugState>(undefined);
  const previous = useRef('');

  useEffect(() => {
    let drawRequest: number | undefined;

    const draw = (): void => {
      drawRequest = undefined;

      const snapshot = latest.current;
      const selection = snapshot?.chunks.some((chunk) => chunk.id === selected) ? selected : '';
      const matrix = snapshot ? view.getVolumeToClip(snapshot.geometry) : undefined;

      setSelectionPending(
        Boolean(snapshot && matrix?.some((value, index) => value !== snapshot.volumeToClip[index])),
      );

      if (canvas.current) {
        drawChunkOutlines(canvas.current, snapshot, matrix, view.getViewport(), {
          outlines,
          selected: selection,
        });
      }

      if (overview.current) {
        drawCameraOverview(
          overview.current,
          snapshot,
          matrix,
          snapshot ? view.getVolumeToCommon(snapshot.geometry) : undefined,
          cameraMode,
          selection,
        );
      }
    };

    const schedule = (): void => {
      drawRequest ??= requestAnimationFrame(draw);
    };

    const poll = (): void => {
      if (!frozen) {
        const reader = view.getReader();
        const unsupported = Boolean(reader && !reader.getDebugState);

        latest.current = reader?.getDebugState?.();

        if (selected && !latest.current?.chunks.some((chunk) => chunk.id === selected)) {
          setSelected('');
        }

        const next = `${unsupported}:${signature(latest.current)}`;

        if (next !== previous.current) {
          previous.current = next;
          setState(latest.current);
          setUnsupportedReader(unsupported);
          schedule();
        }
      }
    };

    poll();
    schedule();

    const timer = setInterval(poll, DIAGNOSTIC_POLL_INTERVAL_MS);
    const unsubscribe = view.subscribe(schedule);
    window.addEventListener('resize', schedule);

    return () => {
      clearInterval(timer);
      unsubscribe();
      window.removeEventListener('resize', schedule);

      if (drawRequest !== undefined) {
        cancelAnimationFrame(drawRequest);
      }
    };
  }, [view, outlines, frozen, selected, cameraMode]);

  const chunks = state?.chunks ?? [];
  const regionUnits = state?.unit === 'region';
  const selectedChunk = chunks.find((chunk) => chunk.id === selected);
  const count = (status: VoxelDebugChunk['status']) =>
    chunks.filter((chunk) => chunk.status === status).length;
  const selectedCount = chunks.filter((chunk) => chunk.selected).length;
  let selectedDescription = selectedChunk?.status ?? '';

  if (selectedChunk?.selected) {
    selectedDescription += `, priority ${selectedChunk.priority.toFixed(2)}`;
  }

  if (selectedChunk?.details) {
    selectedDescription += `. ${selectedChunk.details}`;
  }

  return (
    <>
      <canvas
        ref={canvas}
        id="chunk-outlines"
        aria-hidden="true"
        tabIndex={-1}
        className="pointer-events-none fixed inset-0 z-10 h-full w-full"
      />
      <Card
        id="chunk-inspector"
        data-selected={selectedCount}
        data-loading={count('loading')}
        data-queued={count('queued')}
        data-cached={count('cached')}
        className="fixed top-4 right-4 z-30 grid max-h-[calc(100dvh-2rem)] w-96 max-w-[calc(100vw-2rem)] grid-rows-[auto_minmax(0,1fr)] gap-2 rounded-xl bg-card/80 py-3 backdrop-blur-xl"
        role="complementary"
        aria-labelledby="inspector-title"
      >
        <CardHeader className="flex shrink-0 flex-row items-center justify-between gap-3 px-5">
          <CardTitle className="text-sm">
            <h2 id="inspector-title">Chunk inspector</h2>
          </CardTitle>
          <Button
            variant="ghost"
            size="icon-sm"
            className="pointer-coarse:min-h-12 pointer-coarse:min-w-12"
            onClick={onClose}
            aria-label="Close chunk inspector"
          >
            <XIcon aria-hidden="true" />
          </Button>
        </CardHeader>
        <CardContent className="grid min-h-0 grid-rows-[minmax(0,1fr)_auto_auto_auto] gap-3 px-5 text-sm">
          <figure className="grid min-h-0 grid-rows-[auto_minmax(0,1fr)_auto] gap-2">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-medium">Camera</h3>
              <fieldset className="inline-flex gap-1">
                <legend className="sr-only">Camera overview</legend>
                {(['2d', '3d'] as const).map((mode) => (
                  <Button
                    key={mode}
                    variant={cameraMode === mode ? 'default' : 'ghost'}
                    size="sm"
                    className="tabular-nums pointer-coarse:min-h-12"
                    aria-label={`${mode.toUpperCase()} camera view`}
                    aria-pressed={cameraMode === mode}
                    onClick={() => setCameraMode(mode)}
                  >
                    {mode.toUpperCase()}
                  </Button>
                ))}
              </fieldset>
            </div>
            {/* Shrink the preview on shorter screens so the controls stay visible without scrolling. */}
            <canvas
              ref={overview}
              id="chunk-overview"
              width={640}
              height={480}
              role="img"
              aria-label={
                cameraMode === '3d'
                  ? '3D view of the camera and the volume entry and exit surfaces'
                  : 'Top view of the camera and the volume extent inside its view'
              }
              className="h-full max-h-48 min-h-16 w-full rounded-md bg-muted/40"
            />
            <figcaption className="grid gap-1 text-xs text-muted-foreground">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="w-10 shrink-0 font-medium text-foreground">View</span>
                {cameraMode === '3d' ? (
                  (['entry', 'exit'] as const).map((crossing) => (
                    <span key={crossing} className="inline-flex items-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className="size-2 border"
                        style={{
                          borderColor: CAMERA_COLORS[crossing],
                          backgroundColor: `${CAMERA_COLORS[crossing]}30`,
                        }}
                      />
                      {crossing === 'entry' ? 'Entry' : 'Exit'}
                    </span>
                  ))
                ) : (
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className="size-2 border"
                      style={{
                        borderColor: CAMERA_COLORS.entry,
                        backgroundColor: `${CAMERA_COLORS.entry}18`,
                      }}
                    />
                    In view
                  </span>
                )}
                <span className="inline-flex items-center gap-1.5">
                  <span aria-hidden="true" className="size-2 border border-neutral-500" />
                  Volume
                </span>
              </div>
              <div className="flex items-start gap-3">
                <span className="w-10 shrink-0 font-medium text-foreground">
                  {regionUnits ? 'Regions' : 'Chunks'}
                </span>
                <ul className="flex flex-wrap gap-x-3 gap-y-1" aria-label="Chunk status key">
                  {(
                    [
                      'queued',
                      'loading',
                      'ready',
                      'cached',
                      'outside',
                      'cancelled',
                      'error',
                    ] as const
                  )
                    .filter(
                      (status) =>
                        (status !== 'cancelled' && status !== 'error') || count(status) > 0,
                    )
                    .map((status) => (
                      <li key={status} className="inline-flex items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className="size-2.5 shrink-0"
                          style={{ backgroundColor: CHUNK_COLORS[status] }}
                        />
                        {status === 'cached' ? 'reused' : status}
                      </li>
                    ))}
                </ul>
              </div>
            </figcaption>
          </figure>
          <div className="grid gap-2">
            <div className="flex h-4 items-center justify-between gap-2 text-xs">
              <h3 className="text-sm font-medium">Data</h3>
              <p role="status" className="min-w-0 truncate leading-4 text-muted-foreground">
                {state && frozen
                  ? regionUnits
                    ? 'Region selection frozen'
                    : 'Chunk selection frozen'
                  : state && selectionPending
                    ? regionUnits
                      ? 'Updating region selection…'
                      : 'Updating chunk selection…'
                    : state?.reusedView
                      ? 'Reused assembled view'
                      : ''}
              </p>
            </div>
            <div>
              {state ? (
                <dl
                  id="debug-counters"
                  className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs tabular-nums"
                >
                  <dt className="text-muted-foreground">
                    {regionUnits ? 'Selected regions' : 'Selected chunks'}
                  </dt>
                  <dd className="text-right">
                    {selectedCount} / {chunks.length}
                  </dd>
                  <dt className="text-muted-foreground">Loading / queued</dt>
                  <dd className="text-right">
                    {count('loading')} / {count('queued')}
                  </dd>
                  <dt className="text-muted-foreground">Ready / reused</dt>
                  <dd className="text-right">
                    {count('ready')} / {count('cached')}
                  </dd>
                  <dt className="text-muted-foreground">CPU cache</dt>
                  <dd className="text-right">
                    {(state.cacheBytes / BYTES_PER_MIB).toFixed(1)} /{' '}
                    {(state.maxCacheBytes / BYTES_PER_MIB).toFixed(0)} MiB
                  </dd>
                </dl>
              ) : (
                <p role="status" className="text-xs text-muted-foreground">
                  {unsupportedReader
                    ? 'This reader does not expose chunk diagnostics'
                    : 'Waiting for chunks'}
                </p>
              )}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-2">
            <Label>
              <Checkbox
                id="debug-outlines"
                checked={outlines}
                onCheckedChange={(value) => setOutlines(value === true)}
              />
              Outlines
            </Label>
            <Label>
              <Checkbox
                id="debug-freeze"
                aria-label="Freeze inspector"
                checked={frozen}
                onCheckedChange={(value) => setFrozen(value === true)}
              />
              Freeze
            </Label>
            {slowRequests ? (
              <Label>
                <Checkbox
                  id="debug-slow"
                  checked={slowRequests.enabled}
                  onCheckedChange={(value) => slowRequests.onChange(value === true)}
                />
                Slow requests
              </Label>
            ) : null}
          </div>
          <div className="grid gap-2 [&_[data-slot=native-select-wrapper]]:w-full">
            <Label htmlFor="debug-chunk">{regionUnits ? 'Region' : 'Chunk'}</Label>
            <div className="flex items-center gap-2 [&_[data-slot=native-select-wrapper]]:min-w-0 [&_[data-slot=native-select-wrapper]]:flex-1">
              <NativeSelect
                id="debug-chunk"
                disabled={!state}
                value={selectedChunk ? selected : ''}
                onChange={(event) => setSelected(event.target.value)}
              >
                <NativeSelectOption value="">
                  {regionUnits ? 'All regions' : 'All chunks'}
                </NativeSelectOption>
                <ChunkOptions chunks={chunks} />
              </NativeSelect>
              {onReload ? (
                <Button
                  id="debug-reload"
                  variant="outline"
                  className="pointer-coarse:min-h-12"
                  aria-label="Clear cache and reload"
                  onClick={onReload}
                >
                  Clear cache
                </Button>
              ) : null}
            </div>
            {selectedChunk ? (
              <p
                id="debug-details"
                className="truncate text-xs text-muted-foreground"
                title={selectedDescription}
              >
                {selectedDescription}
              </p>
            ) : null}
          </div>
        </CardContent>
      </Card>
    </>
  );
});
