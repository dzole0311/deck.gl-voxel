import { Button } from '@deck.gl-voxel/example-ui/components/button';
import { Checkbox } from '@deck.gl-voxel/example-ui/components/checkbox';
import { HoverTooltip } from '@deck.gl-voxel/example-ui/components/hover-tooltip';
import { Label } from '@deck.gl-voxel/example-ui/components/label';
import {
  NativeSelect,
  NativeSelectOption,
} from '@deck.gl-voxel/example-ui/components/native-select';
import { Spinner } from '@deck.gl-voxel/example-ui/components/spinner';
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { BoreholeLog } from './borehole.js';
import { BoreholePanel } from './borehole-panel.js';
import {
  type AemField,
  type AemStats,
  AemViewer,
  type Hover,
  INITIAL_VIEW,
  SOURCE_URL,
} from './viewer.js';
import './style.css';

const ChunkInspector = lazy(() =>
  import('@deck.gl-voxel/example-ui/inspector').then((module) => ({
    default: module.ChunkInspector,
  })),
);
const COLORS = [
  [94, 79, 162, 255],
  [50, 136, 189, 255],
  [115, 223, 255, 255],
  [0, 168, 132, 255],
  [163, 255, 115, 255],
  [255, 255, 0, 255],
  [255, 211, 127, 255],
  [255, 170, 0, 255],
  [213, 62, 79, 255],
  [158, 1, 66, 255],
];
const PALETTE = new Uint8Array(COLORS.flat());

// Each color covers one ten-percent interval. One visibility bit controls each interval.
const ALL_CATEGORIES = 2 ** COLORS.length - 1;
const BYTES_PER_MIB = 1024 * 1024;
const PLACES: Readonly<Record<string, readonly [number, number, number]>> = {
  Kingsburg: [-119.55, 36.5, 10.8],
  Salinas: [-121.5, 36.55, 10.3],
  Sacramento: [-121.6, 38.6, 9.8],
  Overlap: [-119.68, 37.04, 12],
  Tulelake: [-121.5, 41.85, 10.4],
};

/** Keeps controls in React while the viewer owns the map and layer lifetimes. */
function App() {
  const [viewer, setViewer] = useState<AemViewer>();
  const [fields, setFields] = useState<readonly AemField[]>();
  const [stats, setStats] = useState<AemStats>();
  const [error, setError] = useState('');
  const [mask, setMask] = useState(ALL_CATEGORIES);
  const [survey, setSurvey] = useState('all');
  const [inspector, setInspector] = useState(false);
  const [hover, setHover] = useState<Hover>();
  const [cellsVisible, setCellsVisible] = useState(true);
  const [backdrop, setBackdrop] = useState(true);
  const [flights, setFlights] = useState(false);
  const [logs, setLogs] = useState(false);
  const [borehole, setBorehole] = useState<BoreholeLog>();
  const closeInspector = useCallback(() => {
    setInspector(false);
    requestAnimationFrame(() => document.getElementById('show-inspector')?.focus());
  }, []);
  const surveyIds = useMemo(() => {
    const ids =
      fields?.flatMap((field) => {
        const id = field.attributes.survey_area_id;

        return typeof id === 'string' ? [id] : [];
      }) ?? [];

    return [...new Set(ids)].sort((left, right) =>
      left.localeCompare(right, undefined, { numeric: true }),
    );
  }, [fields]);

  useEffect(() => {
    if (!('gpu' in navigator)) {
      setError('Open this example in a browser with WebGPU enabled');

      return;
    }

    const canvas = document.querySelector<HTMLCanvasElement>('#volume');

    if (!canvas) {
      return;
    }

    let view: AemViewer;

    try {
      view = new AemViewer(canvas, {
        source: SOURCE_URL,
        palette: PALETTE,
        onHover: setHover,
        onError: (failure) => setError(failure.message),
        onBoreholeClick: (value) => {
          setBorehole(value);
          setInspector(false);
        },
        onSourceLoad: (fields) => {
          setFields(fields);
          setStats(view.getStats());

          if (import.meta.env.DEV) {
            Object.assign(window, { aem: { viewer: view, fields } });
          }
        },
        onSourceUpdate: setStats,
      });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));

      return;
    }

    setViewer(view);

    return () => view.dispose();
  }, []);

  useEffect(() => {
    viewer?.setCategories(mask);
  }, [viewer, mask]);
  useEffect(() => {
    viewer?.setCellsVisible(cellsVisible);
  }, [viewer, cellsVisible]);
  useEffect(() => {
    if (fields) {
      viewer?.setFields(
        new Set(
          fields
            .filter((field) => survey === 'all' || field.attributes.survey_area_id === survey)
            .map((field) => field.path),
        ),
      );
    }
  }, [viewer, fields, survey]);

  useEffect(() => {
    if (!viewer) {
      return;
    }

    if (!flights && !logs) {
      viewer.setContextLayers([]);

      return;
    }

    const controller = new AbortController();
    void import('./context.js')
      .then(({ attachContext }) => {
        if (!controller.signal.aborted) {
          return attachContext(viewer, { flights, logs, survey, signal: controller.signal });
        }
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) {
          setError(failure instanceof Error ? failure.message : String(failure));
        }
      });

    return () => controller.abort();
  }, [viewer, flights, logs, survey]);

  const busy = !error && cellsVisible && (!fields || Boolean(stats?.loadingFields));

  return (
    <>
      <aside
        className={`controls${borehole || inspector ? ' details-open' : ''}`}
        aria-label="AEM controls"
      >
        <div className="panel-heading">
          <Label htmlFor="place">Location</Label>
          <p className="panel-status" role="status" id="status">
            {busy ? (
              <>
                <Spinner className="size-5 motion-reduce:[animation-duration:6s]" />
                Loading view…
              </>
            ) : null}
          </p>
        </div>
        <NativeSelect
          id="place"
          defaultValue="Kingsburg"
          onChange={(event) => {
            const point = PLACES[event.target.value];

            if (point && viewer) {
              viewer.setView({
                ...INITIAL_VIEW,
                longitude: point[0],
                latitude: point[1],
                zoom: point[2],
              });
            }
          }}
        >
          {Object.keys(PLACES).map((name) => (
            <NativeSelectOption key={name}>{name}</NativeSelectOption>
          ))}
        </NativeSelect>
        <Label htmlFor="survey">Surveys</Label>
        <NativeSelect
          id="survey"
          value={survey}
          disabled={!fields}
          onChange={(event) => setSurvey(event.target.value)}
        >
          <NativeSelectOption value="all">All available surveys</NativeSelectOption>
          {surveyIds.map((id) => (
            <NativeSelectOption key={id} value={id}>
              Survey area {id.replace('survey-area-', '')}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <fieldset className="categories">
          <legend>Coarse fraction (%)</legend>
          {COLORS.map((color, index) => (
            <Label key={color.join(',')}>
              <Checkbox
                checked={Boolean(mask & (1 << index))}
                onCheckedChange={(value) =>
                  setMask((current) =>
                    value === true ? current | (1 << index) : current & ~(1 << index),
                  )
                }
              />
              <span
                className="swatch"
                style={{ backgroundColor: `rgb(${color[0]} ${color[1]} ${color[2]})` }}
              />
              {index * 10}–{(index + 1) * 10}
            </Label>
          ))}
        </fieldset>
        <div className="panel-actions">
          <Button variant="outline" size="sm" onClick={() => viewer?.setView({ ...INITIAL_VIEW })}>
            Reset view
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setCellsVisible((visible) => !visible)}
          >
            {cellsVisible ? 'Hide cells' : 'Show cells'}
          </Button>
        </div>
        <Label>
          <Checkbox
            checked={backdrop}
            onCheckedChange={(value) => {
              setBackdrop(value === true);
              viewer?.setContextVisible(value === true);
            }}
          />
          Map backdrop
        </Label>
        <Label>
          <Checkbox checked={flights} onCheckedChange={(value) => setFlights(value === true)} />
          Flight paths
        </Label>
        <Label>
          <Checkbox
            checked={logs}
            onCheckedChange={(value) => {
              setLogs(value === true);

              if (value !== true) {
                setBorehole(undefined);
              }
            }}
          />
          Borehole lithology
        </Label>
        <Button
          id="show-inspector"
          variant={inspector ? 'default' : 'outline'}
          size="sm"
          aria-pressed={inspector}
          onClick={() => {
            setBorehole(undefined);
            setInspector((value) => !value);
          }}
        >
          Chunk inspector
        </Button>
        <p className="help">Heights are exaggerated 20× below local ground.</p>
        {stats ? (
          <p className="metadata">
            Source cache {(stats.cacheBytes / BYTES_PER_MIB).toFixed(0)} MiB
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="error">
            {error}
          </p>
        ) : null}
        <a href="https://data.cnra.ca.gov/dataset/aem" target="_blank" rel="noopener noreferrer">
          DWR source and documentation
        </a>
      </aside>
      {inspector && viewer ? (
        <Suspense
          fallback={<Spinner className="inspector-loading" aria-label="Loading inspector" />}
        >
          <ChunkInspector view={viewer} onClose={closeInspector} />
        </Suspense>
      ) : null}
      {borehole ? (
        <BoreholePanel
          key={borehole.id}
          borehole={borehole}
          onClose={() => {
            setBorehole(undefined);
            viewer?.deck.getCanvas()?.focus();
          }}
        />
      ) : null}
      {hover ? (
        <HoverTooltip x={hover.x} y={hover.y}>
          {'text' in hover ? (
            hover.text
          ) : (
            <>
              <strong>{(hover.hit.value * 100).toFixed(1)}% coarse fraction</strong>
              <br />
              {hover.display.source.field.level?.path === '0'
                ? 'Native grid sample'
                : `Stored ${hover.display.source.field.level?.path} average (${hover.display.source.field.level?.affine[0]} projected meters)`}
              <br />
              Elevation {hover.hit.physicalZ.toFixed(1)} m | Ground {hover.hit.groundZ.toFixed(1)} m
              <br />
              {String(hover.display.field.attributes.title ?? hover.display.field.path)}
            </>
          )}
        </HoverTooltip>
      ) : null}
    </>
  );
}

const root = document.getElementById('root');

if (!root) {
  throw new Error('Missing application root.');
}

createRoot(root).render(<App />);
