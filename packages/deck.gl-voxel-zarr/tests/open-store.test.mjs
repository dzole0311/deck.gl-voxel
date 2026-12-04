import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { IcechunkStore, NotFoundError } from 'icechunk-js';
import {
  defineArrayExtension,
  defineStoreExtension,
  get,
  open,
  root,
  withConsolidatedMetadata,
} from 'zarrita';
import { openZarrStore } from '../dist/index.js';
import { readStoreMetadata } from '../dist/storage/store-metadata.js';
import { withReadCancellation } from '../dist/storage/store-requests.js';

function metadataFixture() {
  const array = {
    zarr_format: 3,
    node_type: 'array',
    shape: [2],
    data_type: 'float32',
    chunk_grid: { name: 'regular', configuration: { chunk_shape: [2] } },
    chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
    codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
    fill_value: 0,
    attributes: {},
  };
  const root = {
    zarr_format: 3,
    node_type: 'group',
    attributes: {},
    consolidated_metadata: {
      kind: 'inline',
      must_understand: false,
      metadata: { temperature: array },
    },
  };
  const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
  const files = new Map([
    ['/zarr.json', encode(root)],
    ['/temperature/zarr.json', encode(array)],
    ['/temperature/c/0', new Uint8Array(new Float32Array([3, 9]).buffer)],
  ]);

  return { files, store: { get: async (path) => files.get(path) } };
}

test('known metadata paths survive opening and wrapping without reading values', async (context) => {
  const source = {
    paths: ['/', '/temperature'],
    get: () => assert.fail('Listing must not read values'),
    listPaths() {
      return this.paths;
    },
  };
  const store = await openZarrStore(source);

  assert.deepEqual(store.listPaths(), ['/', '/temperature']);
  assert.deepEqual(withReadCancellation(store).listPaths(), ['/', '/temperature']);

  context.mock.method(IcechunkStore, 'open', async () => ({
    get: source.get,
    listNodes: () => [{ path: '/' }, { path: '/temperature' }],
  }));

  const repository = await openZarrStore('https://fixture.test/repo.icechunk');

  assert.deepEqual(repository.listPaths(), ['/', '/temperature']);
  assert.deepEqual((await openZarrStore(repository)).listPaths(), ['/', '/temperature']);
});

test('metadata caching retains listing without using it to discover fields', async () => {
  for (const consolidated of [false, true]) {
    let listings = 0;
    const store = await openZarrStore({
      get: async () =>
        new TextEncoder().encode(
          JSON.stringify({
            zarr_format: 3,
            node_type: 'group',
            attributes: {},
            ...(consolidated && { consolidated_metadata: { kind: 'inline', metadata: {} } }),
          }),
        ),
      listPaths: () => {
        listings++;

        return ['/', '/temperature'];
      },
    });
    const cached = await readStoreMetadata(store, new AbortController().signal);

    assert.equal(listings, 0);
    assert.deepEqual(cached.store.listPaths(), ['/', '/temperature']);
    assert.equal(listings, 1);
  }
});

test('Zarr opening is lazy and keeps query parameters, byte ranges and per-read cancellation', async () => {
  const requests = [];
  const opening = new AbortController();
  const store = await openZarrStore('https://fixture.test/data.zarr?access=public', {
    signal: opening.signal,
    fetch: async (request) => {
      requests.push(request);

      return new Response(new Uint8Array([3, 9]), { status: 206 });
    },
  });

  assert.equal(requests.length, 0);
  opening.abort();
  assert.deepEqual(await store.get('/zarr.json'), new Uint8Array([3, 9]));
  assert.equal(requests[0].url, 'https://fixture.test/data.zarr/zarr.json?access=public');
  assert.equal(requests[0].signal.aborted, false);

  await store.getRange('/shard', { offset: 8, length: 2 });
  assert.equal(requests.at(-1).headers.get('Range'), 'bytes=8-9');
  await store.getRange('/shard', { suffixLength: 2 });
  assert.equal(requests.at(-1).headers.get('Range'), 'bytes=-2');

  const reading = new AbortController();

  reading.abort(new Error('Cancelled chunk'));
  await assert.rejects(store.get('/chunk', { signal: reading.signal }), /Cancelled chunk/);
  assert.equal(requests.length, 3);
});

test('opened stores retain optional ranges and caller ownership without inheriting the opening signal', async () => {
  const source = new Map([['/value', new Uint8Array([7])]]);

  source.dispose = () => assert.fail('The caller owns this store');

  const opening = new AbortController();
  const store = await openZarrStore(source, { signal: opening.signal });

  opening.abort();
  assert.equal(store.getRange, undefined);
  assert.deepEqual(await store.get('/value'), new Uint8Array([7]));

  const reading = new AbortController();

  reading.abort(new Error('Read cancelled'));
  await assert.rejects(store.get('/value', { signal: reading.signal }), /Read cancelled/);

  await assert.rejects(openZarrStore(source, { fetch: globalThis.fetch }), /Configure transport/);
  await assert.rejects(openZarrStore(source, { storage: { type: 'zarr' } }), /Configure transport/);

  const ranged = {
    bytes: new Uint8Array([1, 2, 3]),
    get: () => undefined,
    getRange(_path, range) {
      return this.bytes.slice(range.offset, range.offset + range.length);
    },
  };

  assert.deepEqual(
    await (await openZarrStore(ranged)).getRange('/data', { offset: 1, length: 2 }),
    new Uint8Array([2, 3]),
  );
});

test('read cancellation preserves HTTP options through both store extensions', async () => {
  const requests = [];
  const opened = await openZarrStore('https://fixture.test/data.zarr', {
    fetch: async (request) => {
      requests.push(request);

      return new Response(new Uint8Array([4, 8]), { status: 206 });
    },
  });
  const lifetime = new AbortController();
  const batch = new AbortController();
  const reading = new AbortController();
  const store = withReadCancellation(opened, {
    signal: lifetime.signal,
    getBatchSignal: () => batch.signal,
  });
  const options = { signal: reading.signal, cache: 'no-store' };

  await store.get('/value', options);
  await store.getRange('/value', { offset: 0, length: 2 }, options);
  assert.equal(requests.length, 2);
  assert.ok(requests.every((request) => request.cache === 'no-store'));
  assert.equal(options.signal, reading.signal);
  assert.equal(requests[1].headers.get('Range'), 'bytes=0-1');

  batch.abort();
  assert.ok(requests.every((request) => request.signal.aborted));
  assert.equal(lifetime.signal.aborted, false);
  assert.equal(reading.signal.aborted, false);
});

test('completed reads are rejected after their batch is cancelled even if the backend ignores signals', async () => {
  for (const method of ['get', 'getRange']) {
    let complete;
    let batch = new AbortController();
    const store = withReadCancellation(
      {
        get: () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
        getRange: () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      },
      { getBatchSignal: () => batch.signal },
    );
    const reading =
      method === 'get' ? store.get('/data') : store.getRange('/data', { offset: 0, length: 1 });
    const rejected = assert.rejects(reading, /Previous view cancelled/);

    batch.abort(new Error('Previous view cancelled'));
    batch = new AbortController();
    complete(new Uint8Array([5]));
    await rejected;
    assert.equal(batch.signal.aborted, false);
  }
});

test('explicit storage overrides suffix detection without probing metadata', async (context) => {
  context.mock.method(IcechunkStore, 'open', () => assert.fail('Unexpected Icechunk opening'));

  const store = await openZarrStore('https://fixture.test/ordinary.icechunk/', {
    storage: { type: 'zarr' },
    fetch: async () => new Response('{malformed metadata'),
  });

  assert.equal(new TextDecoder().decode(await store.get('/zarr.json')), '{malformed metadata');
});

test('HTTP failures and missing keys never trigger another storage backend', async (context) => {
  context.mock.method(IcechunkStore, 'open', () => assert.fail('Unexpected format fallback'));

  for (const status of [401, 403, 404, 503]) {
    let reads = 0;
    const store = await openZarrStore('https://fixture.test/data', {
      fetch: async () => {
        reads++;

        return new Response(null, { status });
      },
    });

    if (status === 404) {
      assert.equal(await store.get('/zarr.json'), undefined);
    } else {
      await assert.rejects(store.get('/zarr.json'), new RegExp(String(status)));
    }

    assert.equal(reads, 1);
  }
});

test('Icechunk uses the supplied transport for repository and virtual reads', async (context) => {
  const requests = [];
  let sessionOptions;

  context.mock.method(IcechunkStore, 'open', async (storage, options) => {
    sessionOptions = options;
    await storage.getObject('repo', undefined, { signal: options.signal, cache: 'no-cache' });

    return {
      get: (path, request) => storage.getObject(path, undefined, request),
      getRange: (path, range, request) =>
        storage.getObject(path, { start: range.offset, end: range.offset + range.length }, request),
    };
  });

  const opening = new AbortController();
  const store = await openZarrStore('https://fixture.test/repo.icechunk/?access=public', {
    signal: opening.signal,
    fetch: async (request) => {
      request.signal.throwIfAborted();
      requests.push(request);

      return new Response(new Uint8Array([4, 8]), { status: 206 });
    },
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://fixture.test/repo.icechunk/repo?access=public');
  assert.equal(requests[0].cache, 'no-cache');
  opening.abort();
  assert.deepEqual(await store.get('/chunk'), new Uint8Array([4, 8]));
  await store.getRange('/shard', { offset: 8, length: 2 });
  assert.equal(requests.at(-1).headers.get('Range'), 'bytes=8-9');

  const reading = new AbortController();

  await sessionOptions.fetchClient.fetch('https://virtual.test/grib', {
    signal: reading.signal,
    headers: { Range: 'bytes=12-13', 'If-Match': 'revision' },
  });
  assert.equal(requests.at(-1).url, 'https://virtual.test/grib');
  assert.equal(requests.at(-1).headers.get('Range'), 'bytes=12-13');
  assert.equal(requests.at(-1).headers.get('If-Match'), 'revision');
  reading.abort(new Error('Cancelled virtual read'));
  assert.equal(requests.at(-1).signal.aborted, true);
  await assert.rejects(store.get('/chunk', { signal: reading.signal }), /Cancelled virtual read/);
});

test('Icechunk forwards exactly one selected revision and rejects conflicting settings', async (context) => {
  const revisions = [];

  context.mock.method(IcechunkStore, 'open', async (_storage, options) => {
    const { signal: _signal, fetchClient: _fetch, ...revision } = options;

    revisions.push(revision);

    return new Map();
  });

  for (const revision of [
    { branch: 'weather' },
    { tag: 'published' },
    { snapshot: 'snapshot-id' },
  ]) {
    await openZarrStore('https://fixture.test/repository', {
      storage: { type: 'icechunk', ...revision },
    });
  }

  assert.deepEqual(revisions, [
    { branch: 'weather' },
    { tag: 'published' },
    { snapshot: 'snapshot-id' },
  ]);

  for (const revision of [{ branch: '' }, { branch: 'main', tag: 'published' }]) {
    await assert.rejects(
      openZarrStore('https://fixture.test/repository', {
        storage: { type: 'icechunk', ...revision },
      }),
      /Select one nonempty/,
    );
  }

  assert.equal(revisions.length, 3);
});

test('Icechunk transport distinguishes missing objects from failures and does not pretend HTTP can list', async (context) => {
  context.mock.method(IcechunkStore, 'open', async (storage) => {
    assert.equal(await storage.exists('missing'), false);
    await assert.rejects(storage.getObject('missing'), NotFoundError);
    await assert.rejects(storage.exists('private'), /403/);
    await assert.rejects(storage.getObject('broken'), /503/);
    assert.throws(() => storage.listPrefix('refs/'), /cannot list/);

    return new Map();
  });

  await openZarrStore('https://fixture.test/repo.icechunk', {
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      const status = path.endsWith('/missing') ? 404 : path.endsWith('/private') ? 403 : 503;

      return new Response(null, { status });
    },
  });
});

test('opening cancellation reaches pending Icechunk requests', async (context) => {
  let pending;

  context.mock.method(IcechunkStore, 'open', (storage, options) =>
    storage.getObject('repo', undefined, { signal: options.signal }),
  );

  const opening = new AbortController();
  const result = openZarrStore('https://fixture.test/repo.icechunk', {
    signal: opening.signal,
    fetch: (request) =>
      new Promise((_resolve, reject) => {
        pending = request;
        request.signal.addEventListener('abort', () => reject(request.signal.reason), {
          once: true,
        });
      }),
  });
  const rejection = assert.rejects(result, /Cancelled opening/);

  for (let attempt = 0; !pending && attempt < 100; attempt++) {
    await setImmediate();
  }

  assert.ok(pending);
  opening.abort(new Error('Cancelled opening'));
  await rejection;
  assert.equal(pending.signal.aborted, true);
});

test('invalid URLs, storage types and pre-cancelled openings fail before network access', async () => {
  const fetcher = () => assert.fail('Unexpected network access');

  await assert.rejects(openZarrStore('s3://bucket/data', { fetch: fetcher }), /HTTP or HTTPS/);
  await assert.rejects(
    openZarrStore('https://fixture.test/', {
      storage: { type: 'other' },
      fetch: fetcher,
    }),
    /Storage type/,
  );

  const opening = new AbortController();

  opening.abort(new Error('Already cancelled'));

  for (const input of [
    'https://fixture.test/data.zarr',
    'https://fixture.test/repo.icechunk',
    new Map(),
  ]) {
    await assert.rejects(openZarrStore(input, { signal: opening.signal }), /Already cancelled/);
  }
});

test('Zarrita contents survives opening and metadata caching', async () => {
  const { store } = metadataFixture();
  const consolidated = await withConsolidatedMetadata(store, { format: 'v3' });
  const expected = consolidated.contents();
  const opened = await openZarrStore(consolidated);

  assert.deepEqual(opened.contents(), expected);

  const cached = await readStoreMetadata(opened, new AbortController().signal);

  assert.deepEqual(cached.store.contents(), expected);
  assert.deepEqual((await openZarrStore(cached.store)).contents(), expected);
});

test('metadata byte caching preserves cancellation and leaves scalar chunks uncached', async () => {
  const { files } = metadataFixture();

  files.set(
    '/zarr.json',
    new TextEncoder().encode(
      JSON.stringify({ zarr_format: 3, node_type: 'group', attributes: {} }),
    ),
  );

  const reads = [];
  const opening = new AbortController();
  const opened = await readStoreMetadata(
    await openZarrStore({
      get: async (path) => {
        reads.push(path);

        return files.get(path);
      },
    }),
    opening.signal,
  );

  opening.abort(new Error('Opening finished'));
  await opened.store.get('/zarr.json');
  await opened.store.get('/zarr.json');
  assert.deepEqual(reads, ['/zarr.json']);

  const cancelled = new AbortController();
  const reason = new Error('Cached read cancelled');

  cancelled.abort(reason);
  await assert.rejects(
    opened.store.get('/zarr.json', { signal: cancelled.signal }),
    (error) => error === reason,
  );

  await opened.store.get('/temperature/c/0');
  await opened.store.get('/temperature/c/0');
  assert.deepEqual(reads, ['/zarr.json', '/temperature/c/0', '/temperature/c/0']);
});

test('array extensions still run when an array is opened through our store wrappers', async () => {
  const { store } = metadataFixture();
  let transformedChunks = 0;
  const scaleValues = defineArrayExtension((array) => ({
    async getChunk(coordinates, options) {
      const chunk = await array.getChunk(coordinates, options);

      transformedChunks++;

      return { ...chunk, data: Float32Array.from(chunk.data, (value) => value * 2) };
    },
  }));
  const withScaling = defineStoreExtension(() => ({ arrayExtensions: [scaleValues] }));
  const extended = withScaling(store);
  const opened = await openZarrStore(extended);
  const cached = await readStoreMetadata(opened, new AbortController().signal);

  assert.deepEqual(cached.store.arrayExtensions, [scaleValues]);

  const array = await open.v3(root(cached.store).resolve('/temperature'), { kind: 'array' });

  assert.deepEqual([...(await get(array)).data], [6, 18]);
  assert.equal(transformedChunks, 1);
});

test('sync stores keep private fields and prototype methods through opening', async () => {
  class Store {
    #bytes = new Uint8Array([2, 4, 6]);

    get() {
      return this.#bytes;
    }

    getRange(_path, range) {
      return this.#bytes.slice(range.offset, range.offset + range.length);
    }

    contents() {
      return [{ path: '/', kind: 'array', byteLength: this.#bytes.length }];
    }
  }
  const source = new Store();
  const opened = await openZarrStore(source);
  const wrapped = withReadCancellation(opened);

  assert.deepEqual(wrapped.contents(), source.contents());

  const fullRead = wrapped.get('/data');
  const rangeRead = wrapped.getRange('/data', { offset: 1, length: 2 });

  assert.ok(fullRead instanceof Promise);
  assert.ok(rangeRead instanceof Promise);
  assert.deepEqual(await fullRead, new Uint8Array([2, 4, 6]));
  assert.deepEqual(await rangeRead, new Uint8Array([4, 6]));
});

test('adding Icechunk path listing keeps the backend methods bound to their original store', async (context) => {
  class SnapshotStore {
    #nodes = [{ path: '/' }, { path: '/temperature' }];

    async get() {
      return undefined;
    }

    listNodes() {
      return this.#nodes;
    }
  }
  const source = new SnapshotStore();

  context.mock.method(IcechunkStore, 'open', async () => source);

  const opened = await openZarrStore('https://fixture.test/repo.icechunk');

  assert.deepEqual(opened.listPaths(), ['/', '/temperature']);
  assert.deepEqual(opened.listNodes(), source.listNodes());
});

test('the default browser fetch keeps its global receiver when called by FetchStore', async (context) => {
  context.mock.method(globalThis, 'fetch', function () {
    assert.equal(this, globalThis);
    return Promise.resolve(new Response(new Uint8Array([7])));
  });
  const store = await openZarrStore('https://zarr.invalid/data/');
  assert.deepEqual(await store.get('/value'), new Uint8Array([7]));
});
