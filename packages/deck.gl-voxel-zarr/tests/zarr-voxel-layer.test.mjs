import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { OrbitViewport } from '@deck.gl/core';
import { IcechunkStore } from 'icechunk-js';
import { openZarrGridReader, ZarrVoxelLayer } from '../dist/index.js';
import { readVolume } from './fixtures/read-volume.mjs';

const sourceOptions = {
  field: '.',
  layout: { axes: ['time', 'z', 'y', 'x'], origin: [0, 0, 0], spacing: [1, 1, 1] },
};

/** Mounts the public loading layer without allocating GPU resources. */
function mount(props, viewport) {
  const layer = new ZarrVoxelLayer({
    id: 'volume',
    source: 'https://zarr.invalid',
    sourceOptions,
    ...props,
  });

  if (viewport) {
    layer.context = { viewport };
  }

  layer.setState = (state) => {
    layer.state = { ...layer.state, ...state };
  };
  layer.getCurrentLayer = () => layer;
  layer.initializeState();
  layer.updateState({ props: layer.props, oldProps: {} });

  return layer;
}

/** Transfers the current layer's state through a props update as Deck does. */
function update(layer, props, changeFlags = {}) {
  const next = layer.clone(props);

  next.state = layer.state;
  next.context = layer.context;
  next.setState = (state) => {
    next.state = { ...next.state, ...state };
  };
  next.getCurrentLayer = () => next;
  layer.getCurrentLayer = () => next.getCurrentLayer();
  next.updateState({ props: next.props, oldProps: layer.props, changeFlags });

  return next;
}

/**
 * Defers chunks without honoring cancellation, so
 * stale-result rejection is exercised by the layer.
 */
function serve(context) {
  const pending = [];
  const requests = [];

  context.mock.method(globalThis, 'fetch', async (request) => {
    const path = new URL(request.url).pathname;

    requests.push(path);

    if (path === '/zarr.json') {
      return Response.json({
        zarr_format: 3,
        node_type: 'array',
        shape: [3, 1, 1, 2],
        data_type: 'float32',
        chunk_grid: { name: 'regular', configuration: { chunk_shape: [1, 1, 1, 2] } },
        chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
        codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
        fill_value: 0,
        attributes: {},
      });
    }

    if (path.startsWith('/c/')) {
      return new Promise((resolve) => pending.push({ request, resolve }));
    }

    return new Response(null, { status: 404 });
  });

  return { pending, requests };
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) {
      return;
    }

    await setImmediate();
  }

  assert.fail('Expected lifecycle transition did not occur');
}

function resolveFrame(pending, index, value) {
  pending[index].resolve(new Response(new Float32Array([value, value])));
}

/** A real opened Zarr source with controllable prepared reads for layer lifecycle tests. */
async function controlledSource(frameCount, read) {
  const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
  const store = new Map([
    [
      '/zarr.json',
      encode({
        zarr_format: 3,
        node_type: 'array',
        shape: [frameCount, 1, 1, 2],
        data_type: 'float32',
        chunk_grid: { name: 'regular', configuration: { chunk_shape: [frameCount, 1, 1, 2] } },
        chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
        codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
        fill_value: 0,
        attributes: {},
      }),
    ],
    ['/c/0/0/0/0', new Uint8Array(new Float32Array(frameCount * 2).buffer)],
  ]);
  const reader = await openZarrGridReader(store, { field: '.', layout: sourceOptions.layout });
  const template = await reader.read(0);
  const toGrid = (volume) => ({
    ...template,
    values: volume.values,
    dimensions: volume.dimensions,
  });

  reader.read = async (index, options) =>
    toGrid(
      await read(index, {
        ...options,
        onProgress: (volume) => options.onProgress?.(toGrid(volume)),
      }),
    );

  return reader;
}

test('volume layers discover a single child field when field is omitted', async (context) => {
  const metadata = {
    zarr_format: 3,
    node_type: 'array',
    shape: [1, 1, 1],
    data_type: 'float32',
    chunk_grid: { name: 'regular', configuration: { chunk_shape: [1, 1, 1] } },
    chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
    codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
    fill_value: 0,
    attributes: {},
  };
  const paths = [],
    values = [],
    errors = [];

  context.mock.method(globalThis, 'fetch', async (request) => {
    const path = new URL(request.url).pathname;

    paths.push(path);

    if (path === '/zarr.json') {
      return Response.json({
        zarr_format: 3,
        node_type: 'group',
        attributes: {},
        consolidated_metadata: {
          kind: 'inline',
          must_understand: false,
          metadata: { temperature: metadata },
        },
      });
    }

    if (path === '/temperature/c/0/0/0') {
      return new Response(new Float32Array([12]));
    }

    return new Response(null, { status: 404 });
  });

  const layer = mount({
    sourceOptions: { layout: { axes: ['z', 'y', 'x'], origin: [0, 0, 0], spacing: [1, 1, 1] } },
    onVolumeLoad: (volume) => values.push(volume),
    onError: (error) => errors.push(error),
  });

  try {
    await waitFor(() => values.length || errors.length);
    assert.deepEqual(errors, []);
    assert.deepEqual([...values[0].values], [12]);
    assert.deepEqual(paths, ['/zarr.json', '/temperature/c/0/0/0']);
  } finally {
    layer.finalizeState();
  }
});

for (const storage of [undefined, { type: 'icechunk', branch: 'published' }]) {
  test(`volume layers open Icechunk URLs through ${storage ? 'explicit storage settings' : 'suffix detection'}`, async (context) => {
    const files = new Map([
      [
        '/zarr.json',
        new TextEncoder().encode(
          JSON.stringify({
            zarr_format: 3,
            node_type: 'array',
            shape: [1, 1, 1, 2],
            data_type: 'float32',
            chunk_grid: { name: 'regular', configuration: { chunk_shape: [1, 1, 1, 2] } },
            chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
            codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
            fill_value: 0,
            attributes: {},
          }),
        ),
      ],
      ['/c/0/0/0/0', new Uint8Array(new Float32Array([0.25, 0.75]).buffer)],
    ]);
    const opens = [],
      values = [],
      errors = [];

    context.mock.method(IcechunkStore, 'open', async (_backend, options) => {
      opens.push(options);

      return {
        get: async (path) => files.get(path),
        async getRange(path, range) {
          const bytes = files.get(path);

          return 'suffixLength' in range
            ? bytes?.slice(-range.suffixLength)
            : bytes?.slice(range.offset, range.offset + range.length);
        },
      };
    });
    context.mock.method(globalThis, 'fetch', () =>
      assert.fail('The layer bypassed Icechunk storage'),
    );

    const layer = mount({
      source: storage ? 'https://fixture.test/repository' : 'https://fixture.test/repo.icechunk',
      sourceOptions: { ...sourceOptions, ...(storage && { storage }) },
      onVolumeLoad: (volume) => values.push(volume),
      onError: (error) => errors.push(error),
    });

    try {
      await waitFor(() => values.length || errors.length);
      assert.deepEqual(errors, []);
      assert.equal(opens.length, 1);
      assert.equal(opens[0].branch, storage?.branch);
      assert.deepEqual([...values[0].values], [0.25, 0.75]);
    } finally {
      layer.finalizeState();
    }
  });
}

test('frame changes cancel stale reads, preserve the reader and forward style without reloading', async (context) => {
  const { pending, requests } = serve(context);
  const volumes = [],
    states = [];
  let metadataLoads = 0;
  let layer = mount({
    onVolumeLoad: (volume) => volumes.push(volume),
    onSourceLoad: () => metadataLoads++,
    onLoadStateChange: (loading) => states.push(loading),
  });

  await waitFor(() => pending.length === 1);
  layer = update(layer, { frameIndex: 1 });
  await waitFor(() => pending.length === 2);
  assert.ok(pending[0].request.signal.aborted);
  resolveFrame(pending, 1, 0.75);
  await waitFor(() => volumes.length === 1);
  resolveFrame(pending, 0, 0.25);
  await setImmediate();
  assert.equal(volumes.length, 1);
  assert.deepEqual([...layer.state.displayed.volume.values], [0.75, 0.75]);
  assert.equal(metadataLoads, 1);
  assert.deepEqual(states, [true, false]);
  layer = update(layer, { density: 2, showBounds: true });

  const child = layer.renderLayers();

  assert.equal(child.props.density, 2);
  assert.equal(child.props.showBounds, true);
  assert.equal(child.props.volume, layer.state.displayed.volume);
  assert.equal(child.renderLayers().props.parameters.blendColorSrcFactor, 'one');
  assert.equal(child.id, 'volume-volume');
  assert.equal(requests.filter((path) => path === '/zarr.json').length, 1);
  assert.equal(pending.length, 2);
  layer.finalizeState();
});

test('source replacement and finalization abort pending reads without publishing them', async (context) => {
  const { pending } = serve(context);
  const volumes = [];
  const states = [];
  let disposed = 0;
  let layer = mount({
    onVolumeLoad: (volume) => volumes.push(volume),
    onLoadStateChange: (busy) => states.push(busy),
    onSourceLoad: (view) => {
      const dispose = view.dispose;

      view.dispose = () => {
        disposed++;
        dispose();
      };
    },
  });

  await waitFor(() => pending.length === 1);
  layer = update(layer, { source: 'https://other.invalid' });
  await waitFor(() => pending.length === 2);
  assert.ok(pending[0].request.signal.aborted);
  resolveFrame(pending, 0, 0.1);
  await setImmediate();
  assert.equal(volumes.length, 0);
  layer.finalizeState();
  assert.ok(pending[1].request.signal.aborted);
  resolveFrame(pending, 1, 0.2);
  await setImmediate();
  assert.equal(volumes.length, 0);
  layer.finalizeState();
  assert.equal(disposed, 2, 'each owned view is disposed once');
  assert.deepEqual(states, [true], 'finalization does not emit loading callbacks');
});

test('failed replacement keeps the previous complete volume and reports idle', async (context) => {
  const { pending } = serve(context);
  const failures = [],
    states = [];
  let layer = mount({ onLoadStateChange: (loading) => states.push(loading) });

  layer.raiseError = (error) => failures.push(error);
  await waitFor(() => pending.length === 1);
  resolveFrame(pending, 0, 0.5);
  await waitFor(() => !layer.state.loading);

  const previous = layer.state.displayed.volume;

  layer = update(layer, { frameIndex: 10 });
  layer.raiseError = (error) => failures.push(error);
  await waitFor(() => failures.length === 1);
  assert.match(failures[0].message, /outside the Zarr field/);
  assert.equal(layer.state.displayed.volume, previous);
  assert.deepEqual(states, [true, false, true, false]);
  layer.finalizeState();
});

test('frame timeouts reach onError and leave the current volume available', async () => {
  const failures = [];
  const frame = { values: new Float32Array([0.5, 0.5]), dimensions: [2, 1, 1] };
  const reader = await controlledSource(2, async (index, { signal }) => {
    if (index === 0) {
      return frame;
    }

    return new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    );
  });
  let layer = mount({ requestTimeout: 5, source: reader });

  await waitFor(() => !layer.state.loading);

  const complete = layer.state.displayed.volume;

  layer = update(layer, { frameIndex: 1 });
  layer.raiseError = (error) => failures.push(error);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(failures.length, 1);
  assert.equal(failures[0].name, 'TimeoutError');
  assert.equal(layer.state.displayed.volume.values, complete.values);
  assert.equal(layer.state.loading, false);
  layer.finalizeState();
  reader.dispose();
});

test('equivalent nested source options preserve metadata and cache across style and frame updates', async (context) => {
  const { pending, requests } = serve(context);
  const options = { ...structuredClone(sourceOptions), fixedDimensionIndices: {} };
  let layer = mount({ sourceOptions: options });

  await waitFor(() => pending.length === 1);
  resolveFrame(pending, 0, 0.5);
  await waitFor(() => !layer.state.loading);
  layer = update(layer, { sourceOptions: structuredClone(options), density: 2 });
  await setImmediate();
  assert.equal(requests.filter((path) => path === '/zarr.json').length, 1);
  assert.equal(pending.length, 1);
  layer = update(layer, { sourceOptions: structuredClone(options), frameIndex: 1 });
  await waitFor(() => pending.length === 2);
  resolveFrame(pending, 1, 0.75);
  await waitFor(() => !layer.state.loading);
  layer = update(layer, { frameIndex: 0 });
  await waitFor(() => !layer.state.loading);
  assert.equal(pending.length, 2, 'returning to a cached frame does not refetch');
  layer = update(layer, {
    sourceOptions: { ...options, layout: { ...options.layout, origin: [10, 0, 0] } },
  });
  await waitFor(() => pending.length === 3);
  assert.equal(requests.filter((path) => path === '/zarr.json').length, 2);
  resolveFrame(pending, 2, 0.5);
  await waitFor(() => !layer.state.loading);
  assert.deepEqual(layer.state.displayed.volume.origin, [10, 0, 0]);
  layer.finalizeState();
});

test('URL transport applies auth to every request and reopens when credentials change', async (context) => {
  const { pending } = serve(context);
  const seen = [];
  const transport = async (url, details) => {
    assert.equal(url, details.request.url);
    assert.equal(details.propName, 'source');
    assert.ok(details.layer instanceof ZarrVoxelLayer);
    assert.equal(details.signal, details.request.signal);
    seen.push(details.request);

    return globalThis.fetch(details.request);
  };
  const options = {
    core: { fetch: { headers: { Authorization: 'Bearer fixture' }, credentials: 'include' } },
  };
  let layer = mount({ fetch: transport, loadOptions: options });

  await waitFor(() => pending.length === 1);
  assert.ok(seen.length > 1);

  for (const request of seen) {
    assert.equal(request.headers.get('Authorization'), 'Bearer fixture');
    assert.equal(request.credentials, 'include');
  }

  resolveFrame(pending, 0, 0.5);
  await waitFor(() => !layer.state.loading);

  const count = seen.length;

  layer = update(layer, { loadOptions: structuredClone(options), density: 2 });
  await setImmediate();
  assert.equal(seen.length, count);
  layer = update(layer, {
    loadOptions: { fetch: { headers: { Authorization: 'Bearer replacement' } } },
  });
  await waitFor(() => pending.length === 2);

  for (const request of seen.slice(count)) {
    assert.equal(request.headers.get('Authorization'), 'Bearer replacement');
  }

  layer.finalizeState();
  assert.ok(pending[1].request.signal.aborted);
  resolveFrame(pending, 1, 0.75);
});

test('authenticated URL rewriting preserves coordinate reads and sharded byte ranges', async (context) => {
  context.mock.method(globalThis, 'fetch', () => {
    throw new Error('Unexpected global fetch');
  });

  const bytesCodec = { name: 'bytes', configuration: { endian: 'little' } };
  const shard = new Uint8Array(64);

  shard.set(new Uint8Array(new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer));

  const index = new DataView(shard.buffer, 32);

  [0n, 16n, 16n, 16n].forEach((value, offset) => {
    index.setBigUint64(offset * 8, value, true);
  });

  const metadata = (shape, names, attributes = {}) => ({
    zarr_format: 3,
    node_type: 'array',
    shape,
    data_type: 'float32',
    chunk_grid: { name: 'regular', configuration: { chunk_shape: shape } },
    chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
    codecs: [bytesCodec],
    fill_value: 0,
    dimension_names: names,
    attributes,
  });
  const grid = metadata([2, 2, 2], ['height', 'lat', 'lon'], {
    'proj:code': 'EPSG:4326',
    'spatial:dimensions': ['lat', 'lon'],
    'spatial:transform': [1, 0, -1, 0, -1, 1],
    'spatial:shape': [2, 2],
  });

  grid.codecs = [
    {
      name: 'sharding_indexed',
      configuration: {
        chunk_shape: [1, 2, 2],
        codecs: [bytesCodec],
        index_codecs: [bytesCodec],
        index_location: 'end',
      },
    },
  ];

  const seen = [];
  const fetch = async (url, { request }) => {
    const signed = new URL(url);

    signed.searchParams.set('signature', 'fixture');

    const rewritten = new Request(signed, request);

    seen.push(rewritten);
    assert.equal(rewritten.headers.get('Authorization'), 'Bearer fixture');

    const path = signed.pathname;

    if (path === '/zarr.json') {
      return Response.json({ zarr_format: 3, node_type: 'group', attributes: {} });
    }

    if (path === '/grid/zarr.json') {
      return Response.json(grid);
    }

    if (path === '/height/zarr.json') {
      return Response.json(metadata([2], ['height'], { units: 'm' }));
    }

    if (path === '/height/c/0') {
      return new Response(new Float32Array([5, 15]));
    }

    if (path === '/grid/c/0/0/0') {
      const range = rewritten.headers.get('Range');
      const match = /^bytes=(\d*)-(\d*)$/.exec(range ?? '');

      assert.ok(match, 'Zarrita byte ranges must survive the transport hook');

      const start = match[1] ? Number(match[1]) : shard.length - Number(match[2]);
      const end = match[1] && match[2] ? Number(match[2]) : shard.length - 1;

      return new Response(shard.slice(start, end + 1), {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${shard.length}`,
        },
      });
    }

    return new Response(null, { status: 404 });
  };
  const failures = [];
  const layer = mount({
    fetch,
    sourceOptions: { field: 'grid', verticalDimension: 'height', verticalCoordinates: 'height' },
    loadOptions: { core: { fetch: { headers: { Authorization: 'Bearer fixture' } } } },
  });

  layer.raiseError = (error) => failures.push(error);
  await waitFor(() => !layer.state.loading);
  assert.deepEqual(failures, []);
  assert.deepEqual(
    [...layer.state.displayed.volume.values].map(Math.round),
    [3, 4, 1, 2, 7, 8, 5, 6],
  );

  const progressive = await readVolume(layer.state.lifecycle.reader, 0, {
    volumeToClip: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, -1, -1, -1, 1],
    signal: new AbortController().signal,
  });

  assert.deepEqual(progressive, layer.state.displayed.volume);
  assert.ok(seen.some((request) => new URL(request.url).pathname === '/height/c/0'));
  assert.ok(seen.some((request) => request.headers.get('Range') === 'bytes=-32'));
  assert.ok(
    seen.every((request) => new URL(request.url).searchParams.get('signature') === 'fixture'),
  );
  layer.finalizeState();
});

test('viewport reads publish partials, debounce cameras and reject stale frames after cancellation', async () => {
  const geometry = { dimensions: [2, 1, 1], origin: [0, 0, 0], spacing: [1, 1, 1] };
  const requests = [],
    states = [],
    completed = [];
  const viewport = (x) =>
    new OrbitViewport({ id: 'view', width: 400, height: 400, target: [x, 0, 0], zoom: 2 });
  const volume = (value) => ({ ...geometry, values: new Float32Array([value, value]) });
  let layer = mount(
    {
      debounceTime: 10,
      source: () =>
        controlledSource(
          2,
          (index, query) => new Promise((resolve) => requests.push({ index, query, resolve })),
        ),
      onLoadStateChange: (busy) => states.push(busy),
      onVolumeLoad: (result) => completed.push(result),
    },
    viewport(0),
  );

  await waitFor(() => requests.length === 1);

  const partial = { ...geometry, values: new Float32Array([0.5, NaN]) };

  requests[0].query.onProgress(partial);
  assert.equal(layer.state.displayed.volume.values, partial.values);
  assert.equal(layer.state.loading, true);
  assert.equal(completed.length, 0);
  layer = update(layer, { frameIndex: 1 });
  await waitFor(() => requests.length === 2);
  assert.equal(requests[0].query.signal.aborted, true);
  requests[0].query.onProgress(volume(99));
  assert.equal(layer.state.displayed.volume.values, partial.values);
  layer.context = { viewport: viewport(1) };
  layer = update(layer, {}, { viewportChanged: true });
  layer.context = { viewport: viewport(2) };
  layer = update(layer, {}, { viewportChanged: true });
  assert.equal(requests[1].query.signal.aborted, false);

  const movingPartial = volume(0.6);

  requests[1].query.onProgress(movingPartial);
  assert.equal(layer.state.displayed.volume.values, movingPartial.values);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(requests.length, 3);
  assert.equal(requests[1].query.signal.aborted, true);
  requests[1].query.onProgress(volume(98));
  assert.equal(layer.state.displayed.volume.values, movingPartial.values);
  assert.equal(requests[2].index, 1);
  requests[0].resolve(volume(99));
  requests[1].resolve(volume(98));

  const final = volume(0.75);

  requests[2].resolve(final);
  await waitFor(() => !layer.state.loading);
  assert.equal(layer.state.displayed.volume.values, final.values);
  assert.deepEqual(
    completed.map((volume) => volume.values),
    [final.values],
  );
  assert.deepEqual(states, [true, false]);
  layer.context = { viewport: viewport(3) };
  layer = update(layer, {}, { viewportChanged: true });
  layer.finalizeState();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(requests.length, 3, 'finalization cancels a scheduled viewport query');
});

test('failed views restore the completed volume without reporting rollback as progress', async () => {
  const complete = { dimensions: [2, 1, 1], values: new Float32Array([1, 2]) };
  const partial = { dimensions: [2, 1, 1], values: new Float32Array([3, NaN]) };
  const progress = [],
    completed = [],
    failures = [];
  const viewport = new OrbitViewport({ width: 400, height: 400, target: [1, 0.5, 0.5], zoom: 5 });
  let layer = mount(
    {
      source: () =>
        controlledSource(3, async (index, options) => {
          if (index === 0) {
            return complete;
          }

          if (index === 1) {
            options.onProgress(partial);
          }

          throw new Error('Chunk failed');
        }),
      onVolumeProgress: (volume) => progress.push(volume),
      onVolumeLoad: (volume) => completed.push(volume),
    },
    viewport,
  );

  layer.raiseError = (error) => failures.push(error);
  await waitFor(() => !layer.state.loading);
  layer = update(layer, { frameIndex: 1 });
  layer.raiseError = (error) => failures.push(error);
  await waitFor(() => !layer.state.loading);
  assert.equal(layer.state.displayed.volume.values, complete.values);
  assert.deepEqual(
    progress.map((volume) => volume.values),
    [partial.values],
  );
  assert.deepEqual(
    completed.map((volume) => volume.values),
    [complete.values],
  );
  layer = update(layer, { frameIndex: 2 });
  layer.raiseError = (error) => failures.push(error);
  await waitFor(() => !layer.state.loading);
  assert.equal(layer.state.displayed.volume.values, complete.values);
  assert.equal(failures.length, 2);
  assert.deepEqual(
    progress.map((volume) => volume.values),
    [partial.values],
    'a failure before progress must not manufacture a progress event',
  );
  layer.finalizeState();
});

test('a failed first view removes its partial volume and reports the error', async () => {
  const geometry = { dimensions: [2, 1, 1] };
  const partial = { ...geometry, values: new Float32Array([1, NaN]) };
  const progress = [],
    completed = [],
    failures = [];
  const layer = mount(
    {
      source: () =>
        controlledSource(1, async (_index, query) => {
          query.onProgress(partial);
          throw new Error('Chunk failed');
        }),
      onVolumeProgress: (volume) => progress.push(volume),
      onVolumeLoad: (volume) => completed.push(volume),
    },
    new OrbitViewport({ width: 400, height: 400, target: [1, 0.5, 0.5], zoom: 5 }),
  );

  layer.raiseError = (error) => failures.push(error);
  await waitFor(() => failures.length === 1 && !layer.state.loading);
  assert.deepEqual(
    progress.map((volume) => volume.values),
    [partial.values],
  );
  assert.deepEqual(completed, []);
  assert.equal(layer.state.displayed, undefined);
  assert.equal(layer.renderLayers(), null);
  assert.match(failures[0].message, /Chunk failed/);
  layer.finalizeState();
});

test('layer cell limit overrides source options and rejects oversized URL grids before chunk reads', async (context) => {
  const { pending } = serve(context);
  const errors = [];
  let layer = mount({
    sourceOptions: { ...sourceOptions, maxCells: 1 },
    onError: (error) => errors.push(error),
  });

  await waitFor(() => errors.length > 0);
  assert.match(errors[0].message, /maxCells \(1\)/);
  assert.equal(pending.length, 0);
  layer = update(layer, { maxCells: 2 });
  await waitFor(() => pending.length === 1);
  layer.finalizeState();
});

test('failed cell reads restore the matching completed grid and meshes', async () => {
  const displays = [];
  const requests = [];
  const loaded = [];
  const failures = [];
  const volume = (value) => ({ dimensions: [2, 1, 1], values: new Float32Array([value, value]) });
  let layer = mount({
    renderMode: 'cells',
    palette: new Uint8Array([0, 0, 255, 255]),
    source: () =>
      controlledSource(
        2,
        (_index, query) =>
          new Promise((resolve, reject) => requests.push({ query, resolve, reject })),
      ),
    onGridLoad: (grid) => loaded.push(grid),
    onCellsUpdate: (cells) => displays.push(cells),
    onError: (error) => failures.push(error),
  });

  try {
    await waitFor(() => requests.length === 1);
    requests[0].resolve(volume(0.25));
    await waitFor(() => !layer.state.loading);

    const completed = layer.state.completed;
    const mesh = layer.renderLayers()[0].props.mesh;

    layer = update(layer, { frameIndex: 1 });
    await waitFor(() => requests.length === 2);
    requests[1].query.onProgress(volume(0.75));
    await waitFor(() => layer.state.displayed !== completed);
    assert.equal(layer.state.displayed.grid.values[0], 0.75);
    assert.notEqual(layer.renderLayers()[0].props.mesh, mesh);
    requests[1].reject(new Error('Chunk failed'));
    await waitFor(() => !layer.state.loading);
    assert.equal(layer.state.displayed, completed);
    assert.equal(layer.renderLayers()[0].props.mesh, mesh);
    assert.deepEqual(loaded, [completed.grid]);
    assert.equal(
      displays.at(-1)[0].mesh,
      mesh,
      'Application picking must also return to completed cells',
    );
    assert.equal(failures.length, 1);
    assert.match(failures[0].message, /Chunk failed/);
  } finally {
    layer.finalizeState();
  }
});

test('switching modes during cell preparation uses the pending grid and rejects stale meshes', async () => {
  const requests = [];
  const failures = [];
  const volume = (value) => ({ dimensions: [2, 1, 1], values: new Float32Array([value, value]) });
  let layer = mount({
    renderMode: 'cells',
    palette: new Uint8Array([0, 0, 255, 255]),
    source: () =>
      controlledSource(
        2,
        (_index, query) => new Promise((resolve) => requests.push({ query, resolve })),
      ),
    onError: (error) => failures.push(error),
  });

  try {
    await waitFor(() => requests.length === 1);
    requests[0].resolve(volume(0.25));
    await waitFor(() => !layer.state.loading);
    layer = update(layer, { frameIndex: 1 });
    await waitFor(() => requests.length === 2);
    requests[1].query.onProgress(volume(0.75));

    const pending = layer.state.lifecycle.preparing;

    assert.equal(pending.grid.values[0], 0.75);
    assert.equal(layer.state.displayed.grid.values[0], 0.25);
    layer = update(layer, { renderMode: 'volume' });
    assert.equal(pending.controller.signal.aborted, true);
    assert.equal(layer.renderLayers().props.volume.values[0], 0.75);
    await setImmediate();
    assert.equal(layer.state.displayed.kind, 'volume');
    assert.equal(layer.state.lifecycle.preparing, undefined);
    assert.equal(requests.length, 2, 'changing modes does not reread the source');
    requests[1].resolve(volume(1));
    await waitFor(() => !layer.state.loading);
    assert.equal(layer.renderLayers().props.volume.values[0], 1);
    assert.equal(layer.state.displayed, layer.state.completed);
    assert.deepEqual(failures, []);
  } finally {
    layer.finalizeState();
  }
});

for (const renderMode of ['volume', 'cells']) {
  test(`${renderMode} loads only the selected frame and reuses previously read chunks`, async (context) => {
    const { pending, requests } = serve(context);
    const states = [];
    let layer = mount({
      renderMode,
      ...(renderMode === 'cells' && { palette: new Uint8Array([0, 0, 255, 255]) }),
      onLoadStateChange: (loading) => states.push(loading),
    });

    try {
      await waitFor(() => pending.length === 1);
      resolveFrame(pending, 0, 0.25);
      await waitFor(() => !layer.state.loading);
      await setImmediate();
      assert.equal(pending.length, 1, 'idle layers do not request another frame');
      assert.equal(layer.state.displayed.grid.values[0], 0.25);
      layer = update(layer, { frameIndex: 1 });
      await waitFor(() => pending.length === 2);
      resolveFrame(pending, 1, 0.75);
      await waitFor(() => !layer.state.loading);
      await setImmediate();
      assert.equal(pending.length, 2);
      assert.equal(layer.state.displayed.grid.values[0], 0.75);
      layer = update(layer, { frameIndex: 0 });
      await waitFor(() => !layer.state.loading);
      assert.equal(pending.length, 2, 'returning to a frame uses cached chunks');
      assert.equal(layer.state.displayed.grid.values[0], 0.25);
      assert.deepEqual(states, [true, false, true, false, true, false]);
      assert.equal(requests.filter((path) => path === '/zarr.json').length, 1);
    } finally {
      layer.finalizeState();
    }
  });
}

test('source limits reach the reader while the layer validates its request timeout', async (context) => {
  const { pending } = serve(context);

  for (const [props, message] of [
    [{ maxCells: 0 }, /allocation limits/],
    [{ sourceOptions: { ...sourceOptions, maxBytes: -1 } }, /allocation limits/],
    [{ maxCacheBytes: -1 }, /Cache bytes/],
    [{ maxRequests: 0 }, /maxRequests/],
    [{ requestTimeout: -1 }, /requestTimeout/],
  ]) {
    const errors = [];
    const layer = mount({ ...props, onError: (error) => errors.push(error) });

    try {
      await waitFor(() => !layer.state.loading);
      assert.equal(errors.length, 1);
      assert.match(errors[0].message, message);
      assert.equal(pending.length, 0, 'invalid limits do not read source chunks');
    } finally {
      layer.finalizeState();
    }
  }
});

test('hidden cell layers cancel pending reads and resume the current frame without publishing stale meshes', async () => {
  const requests = [];
  const updates = [];
  const source = await controlledSource(
    2,
    (_index, query) =>
      new Promise((resolve) => {
        requests.push({ query, resolve });
      }),
  );
  let layer = mount({
    source,
    renderMode: 'cells',
    palette: new Uint8Array([0, 0, 255, 255]),
    visible: false,
    onCellsUpdate: (meshes) => updates.push(meshes),
  });

  try {
    await setImmediate();
    assert.equal(requests.length, 0);
    layer = update(layer, { visible: true });
    await waitFor(() => requests.length === 1);
    requests[0].resolve({ dimensions: [2, 1, 1], values: new Float32Array([0.25, 0.25]) });
    await waitFor(() => !layer.state.loading);
    assert.equal(updates.length, 1);
    const completed = layer.state.completed;
    layer = update(layer, { frameIndex: 1 });
    await waitFor(() => requests.length === 2);
    layer = update(layer, { visible: false });
    assert.equal(requests[1].query.signal.aborted, true);
    requests[1].resolve({ dimensions: [2, 1, 1], values: new Float32Array([0.75, 0.75]) });
    await setImmediate();
    assert.equal(layer.state.completed, completed);
    assert.equal(updates.length, 1);
    layer = update(layer, { visible: true });
    await waitFor(() => requests.length === 3);
    requests[2].resolve({ dimensions: [2, 1, 1], values: new Float32Array([0.5, 0.5]) });
    await waitFor(() => !layer.state.loading);
    assert.equal(updates.length, 2);
  } finally {
    layer.finalizeState();
    source.dispose();
  }
});

test('changing cell palette size waits for compatible mesh bins without reading the source again', async () => {
  let reads = 0;
  const source = await controlledSource(1, async () => {
    reads++;
    return { dimensions: [2, 1, 1], values: new Float32Array([0.25, 0.75]) };
  });
  let layer = mount({ source, renderMode: 'cells', palette: new Uint8Array([0, 0, 255, 255]) });
  try {
    await waitFor(() => !layer.state.loading);
    assert.equal(layer.renderLayers()[0].props.mesh.binCount, 1);
    layer = update(layer, { palette: new Uint8Array([255, 0, 0, 255, 0, 0, 255, 255]) });
    assert.equal(
      layer.renderLayers().length,
      0,
      'An old mesh must not reach the renderer with the wrong palette size',
    );
    await waitFor(
      () =>
        layer.state.displayed?.kind === 'cells' && layer.state.displayed.meshes[0].binCount === 2,
    );
    assert.equal(layer.renderLayers()[0].props.mesh.binCount, 2);
    assert.equal(reads, 1);
  } finally {
    layer.finalizeState();
    source.dispose();
  }
});

test('replacing a hidden source opens the new reader only when the layer becomes visible', async () => {
  const reads = [0, 0];
  const sources = await Promise.all(
    [0.25, 0.75].map((value, index) =>
      controlledSource(1, async () => {
        reads[index]++;
        return { dimensions: [2, 1, 1], values: new Float32Array([value, value]) };
      }),
    ),
  );
  let layer = mount({
    source: sources[0],
    renderMode: 'cells',
    palette: new Uint8Array([0, 0, 255, 255]),
  });
  try {
    await waitFor(() => !layer.state.loading);
    layer = update(layer, { visible: false, source: sources[1] });
    await setImmediate();
    assert.deepEqual(reads, [1, 0]);
    layer = update(layer, { visible: true });
    await waitFor(() => !layer.state.loading);
    assert.deepEqual(reads, [1, 1]);
    assert.equal(layer.state.displayed.grid.values[0], 0.75);
  } finally {
    layer.finalizeState();
    for (const source of sources) {
      source.dispose();
    }
  }
});
