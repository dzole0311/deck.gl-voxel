import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { defineArrayExtension, get, open, root, slice } from 'zarrita';
import { SourceChunkCache } from '../dist/index.js';

const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
const bytesCodec = { name: 'bytes', configuration: { endian: 'little' } };
const metadata = {
  zarr_format: 3,
  node_type: 'array',
  shape: [8],
  data_type: 'float32',
  chunk_grid: { name: 'regular', configuration: { chunk_shape: [2] } },
  chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
  codecs: [bytesCodec],
  dimension_names: ['height'],
  fill_value: 0,
  attributes: { units: 'm' },
};

function chunk(values) {
  return { data: Float32Array.from(values), shape: [values.length], stride: [1] };
}

async function until(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) {
      return;
    }

    await setImmediate();
  }

  assert.fail('Expected source read did not start');
}

async function controlledArray(load) {
  const array = await open(new Map([['/zarr.json', encode(metadata)]]), { kind: 'array' });

  return defineArrayExtension(() => ({ getChunk: load }))(array);
}

for (const version of [2, 3]) {
  test(`Zarr v${version} bounded reads reuse native chunks and preserve Zarrita array access`, async () => {
    const files = new Map(
      version === 3
        ? [['/zarr.json', encode(metadata)]]
        : [
            [
              '/.zarray',
              encode({
                zarr_format: 2,
                shape: [8],
                chunks: [2],
                dtype: '<f4',
                compressor: null,
                filters: null,
                order: 'C',
                fill_value: 0,
              }),
            ],
            ['/.zattrs', encode({ units: 'm', _ARRAY_DIMENSIONS: ['height'] })],
          ],
    );

    for (let index = 0; index < 4; index++) {
      files.set(
        version === 3 ? `/c/${index}` : `/${index}`,
        new Uint8Array(new Float32Array([index * 2, index * 2 + 1]).buffer),
      );
    }

    const reads = [];
    const store = {
      get: async (path) => {
        reads.push(path);

        return files.get(path);
      },
    };
    const cache = new SourceChunkCache({ maxBytes: 32 });
    const array = cache.wrapArray(await open(store, { kind: 'array' }));

    assert.equal(array.dtype, 'float32');
    assert.equal(array.attrs.units, 'm');
    assert.equal(array.is('number'), true);
    assert.deepEqual([...(await get(array, [slice(1, 4)])).data], [1, 2, 3]);

    const reopened = cache.wrapArray(await open(store, { kind: 'array' }));

    assert.deepEqual([...(await get(reopened, [slice(0, 3)])).data], [0, 1, 2]);
    assert.equal(
      reads.filter((path) => (version === 3 ? path.includes('/c/') : /^\/\d+$/.test(path))).length,
      2,
    );
    assert.equal(cache.byteLength, 16);
    cache.dispose();
  });
}

test('cache identity includes the opened store and array path and every chunk coordinate', async () => {
  const files = new Map([
    ['/a/zarr.json', encode(metadata)],
    ['/b/zarr.json', encode(metadata)],
    ['/a/c/0', new Uint8Array(new Float32Array([1, 2]).buffer)],
    ['/b/c/0', new Uint8Array(new Float32Array([3, 4]).buffer)],
  ]);
  const secondSnapshot = new Map(files);

  secondSnapshot.set('/a/c/0', new Uint8Array(new Float32Array([5, 6]).buffer));

  const cache = new SourceChunkCache({ maxBytes: 64 });
  const first = await open(root(files).resolve('a'), { kind: 'array' });
  const otherPath = await open(root(files).resolve('b'), { kind: 'array' });
  const otherSnapshot = await open(root(secondSnapshot).resolve('a'), { kind: 'array' });

  assert.deepEqual([...(await cache.read(first, [0])).data], [1, 2]);
  assert.deepEqual([...(await cache.read(otherPath, [0])).data], [3, 4]);
  assert.deepEqual([...(await cache.read(otherSnapshot, [0])).data], [5, 6]);

  const temporal = {
    chunks: [1, 1, 1],
    shape: [2, 2, 2],
    getChunk: async (coords) =>
      chunk([coords.reduce((value, coordinate) => value * 10 + coordinate, 0)]),
  };

  assert.equal((await cache.read(temporal, [0, 1, 0])).data[0], 10);
  assert.equal((await cache.read(temporal, [1, 0, 0])).data[0], 100);
  assert.equal((await cache.read(temporal, [0, 0, 1])).data[0], 1);
  cache.dispose();
});

test('overlapping readers share decoding while cancellation stays independent', async () => {
  let finish, transportSignal;
  let reads = 0;
  const array = await controlledArray((_, request) => {
    reads++;
    transportSignal = request.signal;

    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const cache = new SourceChunkCache({ maxBytes: 16 });
  const cancelled = new AbortController();
  const first = assert.rejects(cache.read(array, [0], cancelled.signal), /left view/);
  const second = get(cache.wrapArray(array), [slice(0, 2)]);

  await until(() => finish);
  cancelled.abort(new Error('left view'));
  await first;
  assert.equal(transportSignal.aborted, false);
  finish(chunk([10, 20]));
  assert.deepEqual([...(await second).data], [10, 20]);
  assert.equal(reads, 1);
  assert.equal(cache.getStatus(array, [0]), 'cached');
  cache.dispose();
});

test('higher-priority Zarrita reads promote queued chunks', async () => {
  const started = [],
    pending = new Map();
  const array = await controlledArray((coords) => {
    const index = coords[0];

    started.push(index);

    return new Promise((resolve) => pending.set(index, resolve));
  });
  const cache = new SourceChunkCache({ maxBytes: 32, maxRequests: 1 });
  const active = cache.read(array, [0]);

  await until(() => pending.has(0));

  const lowerPriority = cache.wrapArray(array, { priority: 100 });
  const later = get(lowerPriority, [slice(2, 4)]);
  const promoted = get(lowerPriority, [slice(4, 6)]);

  await until(() => cache.getStatus(array, [2]) === 'queued');

  const higherPriority = get(cache.wrapArray(array, { priority: 0 }), [slice(4, 6)]);

  pending.get(0)(chunk([0, 1]));
  await active;
  await until(() => pending.has(2));
  assert.deepEqual(started, [0, 2]);
  pending.get(2)(chunk([4, 5]));
  await Promise.all([promoted, higherPriority]);
  await until(() => pending.has(1));
  pending.get(1)(chunk([2, 3]));
  await later;
  assert.deepEqual(started, [0, 2, 1]);
  cache.dispose();
});

test('different arrays share one request limit and retained byte budget', async () => {
  let releaseFirst;
  const started = [];
  const first = await controlledArray(() => {
    started.push('first');

    return new Promise((resolve) => {
      releaseFirst = resolve;
    });
  });
  const second = await controlledArray(async () => {
    started.push('second');

    return chunk([3, 4]);
  });
  const cache = new SourceChunkCache({ maxBytes: 8, maxRequests: 1 });
  const firstRead = cache.read(first, [0]);

  await until(() => releaseFirst);

  const secondRead = cache.read(second, [0]);

  await until(() => cache.getStatus(second, [0]) === 'queued');
  assert.deepEqual(started, ['first']);
  releaseFirst(chunk([1, 2]));
  await Promise.all([firstRead, secondRead]);
  assert.deepEqual(started, ['first', 'second']);
  assert.equal(cache.byteLength, 8);
  assert.equal(cache.has(first, [0]), false);
  assert.equal(cache.has(second, [0]), true);
  cache.dispose();
});

test('numeric coordinate and mask types use the same cache without float32 conversion', async () => {
  for (const [dtype, values] of [
    ['int16', new Int16Array([-3, 12])],
    ['float64', new Float64Array([1.25, 2.5])],
    ['uint8', new Uint8Array([0, 1])],
    ['int64', new BigInt64Array([1n, 2n])],
    ['uint64', new BigUint64Array([1n, 2n])],
  ]) {
    const files = new Map([
      ['/zarr.json', encode({ ...metadata, data_type: dtype })],
      ['/c/0', new Uint8Array(values.buffer)],
    ]);
    const cache = new SourceChunkCache({ maxBytes: 32 });
    const array = cache.wrapArray(await open(files, { kind: 'array' }));
    const result = await get(array, [slice(0, 2)]);

    assert.equal(result.data.constructor, values.constructor);
    assert.deepEqual([...result.data], [...values]);
    assert.equal(cache.byteLength, values.byteLength);
    cache.dispose();
  }
});

test('abandoned and failed reads can be retried without caching late data', async () => {
  const pending = [];
  const array = await controlledArray(
    (_, request) =>
      new Promise((resolve, reject) => pending.push({ resolve, reject, signal: request.signal })),
  );
  const cache = new SourceChunkCache({ maxBytes: 8 });
  const controller = new AbortController();
  const abandoned = assert.rejects(cache.read(array, [0], controller.signal), /abandoned/);

  await until(() => pending.length === 1);
  controller.abort(new Error('abandoned'));
  await abandoned;
  assert.equal(pending[0].signal.aborted, true);

  const failed = assert.rejects(cache.read(array, [0]), /source failed/);

  await until(() => pending.length === 2);
  pending[0].resolve(chunk([1, 2]));
  pending[1].reject(new Error('source failed'));
  await failed;
  assert.equal(cache.has(array, [0]), false);

  const retried = cache.read(array, [0]);

  await until(() => pending.length === 3);
  pending[2].resolve(chunk([3, 4]));
  assert.deepEqual([...(await retried).data], [3, 4]);
  cache.dispose();
});

test('retained bytes detach larger backing buffers and obey LRU eviction', async () => {
  const buffer = new Float32Array(1024);

  buffer.set([1, 2, 3, 4]);

  const array = await controlledArray(async ([index]) => ({
    data: buffer.subarray(index * 2, index * 2 + 2),
    shape: [2],
    stride: [1],
  }));
  const cache = new SourceChunkCache({ maxBytes: 8 });
  const first = await cache.read(array, [0]);

  assert.notEqual(first.data.buffer, buffer.buffer);
  assert.equal(first.data.buffer.byteLength, 8);
  assert.equal(cache.byteLength, 8);
  await cache.read(array, [1]);
  assert.equal(cache.has(array, [0]), false);
  assert.equal(cache.has(array, [1]), true);
  assert.equal(cache.byteLength, 8);
  cache.clear();
  assert.equal(cache.byteLength, 0);
  assert.deepEqual([...(await cache.read(array, [0])).data], [1, 2]);
  cache.dispose();
});

test('oversized chunks are returned without retention and invalid queries do not load', async () => {
  let reads = 0;
  const array = await controlledArray(async () => {
    reads++;

    return chunk([1, 2]);
  });
  const cache = new SourceChunkCache({ maxBytes: 4 });

  for (const coords of [[], [-1], [0.5], [4], [Number.NaN]]) {
    await assert.rejects(cache.read(array, coords), /chunk coordinates/i);
  }

  await assert.rejects(cache.read(array, [0], undefined, Number.NaN), /priority/);
  assert.equal(reads, 0);
  await cache.read(array, [0]);
  assert.equal(cache.byteLength, 0);
  assert.equal(cache.has(array, [0]), false);
  cache.dispose();
});

test('disposal cancels subscribers even when a source ignores cancellation', async () => {
  let finish;
  const array = await controlledArray(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const cache = new SourceChunkCache({ maxBytes: 8 });
  const pending = assert.rejects(cache.read(array, [0]), /disposed/);

  await until(() => finish);
  cache.dispose();
  await pending;
  finish(chunk([1, 2]));
  await setImmediate();
  assert.equal(cache.byteLength, 0);
  await assert.rejects(cache.read(array, [0]), /disposed/);
});

test('Zarrita chunk batches start at the highest-priority chunk and keep array order in the result', async () => {
  const started = [];
  const array = await controlledArray(async ([index]) => {
    started.push(index);
    return chunk([index * 2, index * 2 + 1]);
  });
  const cache = new SourceChunkCache({ maxBytes: 1024, maxRequests: 1 });

  try {
    const values = await get(
      cache.wrapArray(array, { priority: ([index]) => Math.abs(index - 2) }),
    );
    assert.equal(started[0], 2);
    assert.deepEqual([...values.data], [0, 1, 2, 3, 4, 5, 6, 7]);
  } finally {
    cache.dispose();
  }
});
