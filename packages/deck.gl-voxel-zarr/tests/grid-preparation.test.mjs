import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { IcechunkStore } from 'icechunk-js';
import { cellValue } from '../../deck.gl-voxel/dist/cells/grid.js';
import {
  openZarrField,
  openZarrGridReader,
  openZarrGridViewReader,
  openZarrStore,
  prepareFieldGrid,
  prepareGridCells,
  readFieldMetadata,
  SourceChunkCache,
} from '../dist/index.js';
import { CellRegionLoading } from '../dist/viewport-loading/cell-region-loading.js';

const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
const region = { start: [0, 0, 0], end: [2, 1, 3] };
const placement = { origin: [10, 20, -30], spacing: [2, -3, 10], crs: 'EPSG:4326' };

function fixture() {
  const files = new Map([
    ['/zarr.json', encode({ zarr_format: 3, node_type: 'group', attributes: {} })],
  ]);
  const reads = [];
  const store = {
    async get(path, options) {
      options?.signal?.throwIfAborted();
      reads.push(path);

      return files.get(path);
    },
  };

  const add = (path, names, shape, chunks, values, attrs = {}, dtype = 'float32') => {
    files.set(
      `/${path}/zarr.json`,
      encode({
        zarr_format: 3,
        node_type: 'array',
        shape,
        dimension_names: names,
        data_type: dtype,
        chunk_grid: { name: 'regular', configuration: { chunk_shape: chunks } },
        chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
        fill_value: 0,
        codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
        attributes: attrs,
      }),
    );

    const constructors = {
      uint8: Uint8Array,
      float32: Float32Array,
      float64: Float64Array,
      int16: Int16Array,
    };
    const chunkCounts = shape.map((size, axis) => Math.ceil(size / chunks[axis]));
    const positions = Array(shape.length).fill(0);
    const count = chunks.reduce((total, size) => total * size, 1);

    const write = (axis) => {
      if (axis < shape.length) {
        for (let i = 0; i < chunkCounts[axis]; i++) {
          positions[axis] = i;
          write(axis + 1);
        }

        return;
      }

      const data = new constructors[dtype](count);

      for (let flat = 0; flat < count; flat++) {
        let remaining = flat;
        const cell = positions.map((position, dimension) => position * chunks[dimension]);

        for (let dimension = shape.length - 1; dimension >= 0; dimension--) {
          cell[dimension] += remaining % chunks[dimension];
          remaining = Math.floor(remaining / chunks[dimension]);
        }

        data[flat] = cell.some((value, dimension) => value >= shape[dimension]) ? 0 : values(cell);
      }

      files.set(`/${path}/c/${positions.join('/')}`, new Uint8Array(data.buffer));
    };

    write(0);
  };

  const field = async (path = 'values', options = {}) =>
    readFieldMetadata(await openZarrField(store, { field: path }), options);

  return { add, store, files, reads, field };
}

function cache() {
  return new SourceChunkCache({ maxBytes: 4096, maxRequests: 2 });
}

test('forecast steps can use explicit display Z without interpreting seconds as height', async () => {
  const data = fixture();

  data.add(
    'temperature',
    ['init_time', 'lead_time', 'latitude', 'longitude'],
    [2, 3, 1, 2],
    [1, 3, 1, 2],
    ([run, lead, , x]) => run * 100 + lead * 10 + x,
  );
  data.add('lead_time', ['lead_time'], [3], [3], ([step]) => step * 21600, {
    standard_name: 'forecast_period',
    units: 'seconds',
  });

  const field = await data.field('temperature', { axes: [null, 'z', 'y', 'x'] });
  const chunks = cache();

  try {
    const grid = await prepareFieldGrid(field, {
      cache: chunks,
      placement: { origin: [-1, 1, -500], spacing: [1, -1, 1000], crs: 'EPSG:4326' },
      selection: { 0: 1 },
      region: { start: [0, 0, 0], end: [2, 1, 3] },
    });

    assert.deepEqual(grid.dimensions, [2, 1, 3]);
    assert.deepEqual([...grid.values], [100, 101, 110, 111, 120, 121]);
    assert.deepEqual([...grid.vertical.centers], [0, 1000, 2000]);
    assert.ok(!data.reads.some((path) => path.startsWith('/lead_time/c/')));
  } finally {
    chunks.dispose();
  }
});

test('plain Zarr prepares only a bounded region with explicit placement and fixed dimensions', async () => {
  const data = fixture();

  data.add(
    'values',
    ['x', 'time', 'z', 'y', 'member'],
    [6, 2, 3, 3, 2],
    [2, 2, 2, 2, 1],
    ([x, t, z, y, member]) => x + y * 10 + z * 100 + t * 1000 + member * 10000,
  );

  const field = await data.field('values', { axes: ['x', 'time', 'z', 'y', null] });
  const chunks = cache();

  try {
    const result = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      selection: { 1: 1, 4: 1 },
      region: { start: [2, 1, 0], end: [4, 3, 3] },
    });

    assert.deepEqual(result.dimensions, [2, 2, 3]);
    assert.deepEqual(
      [...result.values],
      [11012, 11013, 11022, 11023, 11112, 11113, 11122, 11123, 11212, 11213, 11222, 11223],
    );

    assert.ok(result.readiness.every((value) => value === 1));
    assert.deepEqual(result.horizontal.affine, [2, 0, 15, 0, -3, 15.5]);
    assert.deepEqual([...result.vertical.centers], [-25, -15, -5]);

    const sourceReads = data.reads.filter((path) => path.includes('/c/'));

    assert.ok(sourceReads.every((path) => path.startsWith('/values/c/1/0/')));
    await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      selection: { 1: 1, 4: 1 },
      region: { start: [2, 1, 0], end: [4, 3, 3] },
    });

    assert.equal(data.reads.filter((path) => path.includes('/c/')).length, sourceReads.length);
  } finally {
    chunks.dispose();
  }
});

test('packing and missing rules run before float32 conversion and zero fill remains valid', async () => {
  const data = fixture();

  data.add(
    'values',
    ['z', 'y', 'x'],
    [1, 1, 6],
    [1, 1, 6],
    ([, , x]) => [0, -9, -8, 2, 5, 6][x],
    { scale_factor: 2, add_offset: 10, _FillValue: -9, missing_value: -8, valid_range: [0, 5] },
    'int16',
  );

  const field = await data.field('values', { axes: ['z', 'y', 'x'] });
  const chunks = cache();

  try {
    const result = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region: { start: [0, 0, 0], end: [6, 1, 1] },
    });

    assert.deepEqual([...result.values], [10, NaN, NaN, 14, 20, NaN]);
    assert.deepEqual([...result.readiness], [1, 2, 2, 1, 1, 2]);
  } finally {
    chunks.dispose();
  }
});

test('Zarr v2 column-major storage keeps the same XYZ output order', async () => {
  const data = fixture();

  data.files.delete('/zarr.json');
  data.files.set('/.zgroup', encode({ zarr_format: 2 }));
  data.files.set('/.zattrs', encode({}));
  data.files.set(
    '/values/.zarray',
    encode({
      zarr_format: 2,
      shape: [2, 2, 2],
      chunks: [2, 2, 2],
      dtype: '<i2',
      order: 'F',
      compressor: null,
      filters: null,
      fill_value: 0,
    }),
  );
  data.files.set(
    '/values/.zattrs',
    encode({ _ARRAY_DIMENSIONS: ['z', 'y', 'x'], scale_factor: 0.1 }),
  );
  data.files.set(
    '/values/0.0.0',
    new Uint8Array(new Int16Array([0, 100, 10, 110, 1, 101, 11, 111]).buffer),
  );

  const field = await data.field('values', { axes: ['z', 'y', 'x'] });
  const chunks = cache();

  try {
    const result = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region: { start: [0, 0, 0], end: [2, 2, 2] },
    });

    assert.deepEqual([...result.values], [0, 0.1, 1, 1.1, 10, 10.1, 11, 11.1].map(Math.fround));
  } finally {
    chunks.dispose();
  }
});

test('packed length coordinates and regular target arithmetic agree at profile endpoints', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [2, 1, 2], [1, 1, 2], ([z, , x]) => z * 10 + x);
  data.add(
    'height',
    ['z'],
    [2],
    [2],
    ([z]) => [0, 10][z],
    { units: 'cm', positive: 'up', scale_factor: 2, add_offset: 10 },
    'int16',
  );

  const field = await data.field('values', {
    axes: ['z', 'y', 'x'],
    verticalCoordinates: 'height',
  });
  const chunks = cache();

  try {
    const result = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region: { start: [0, 0, 0], end: [2, 1, 2] },
      vertical: { origin: 0, spacing: 0.2, count: 2 },
    });

    assert.deepEqual([...result.values], [0, 1, 10, 11]);
  } finally {
    chunks.dispose();
  }
});

for (const sourceDescending of [false, true]) {
  for (const targetDescending of [false, true]) {
    test(`vertical interpolation handles source descending=${sourceDescending} and target descending=${targetDescending}`, async () => {
      const data = fixture();
      const heights = sourceDescending ? [20, 7, 0] : [0, 7, 20];

      data.add('values', ['z', 'y', 'x'], [3, 1, 2], [1, 1, 2], ([z, , x]) => heights[z] * 2 + x);
      data.add('height', ['z'], [3], [3], ([z]) => heights[z], { units: 'm', positive: 'up' });

      const field = await data.field('values', {
        axes: ['z', 'y', 'x'],
        verticalCoordinates: 'height',
      });
      const chunks = cache();

      try {
        const result = await prepareFieldGrid(field, {
          cache: chunks,
          placement,
          region,
          vertical: {
            origin: targetDescending ? 22.5 : -2.5,
            spacing: targetDescending ? -5 : 5,
            count: 5,
          },
        });
        const expected = targetDescending ? [20, 15, 10, 5, 0] : [0, 5, 10, 15, 20];

        assert.deepEqual(
          [...result.values],
          expected.flatMap((height) => [height * 2, height * 2 + 1]),
        );

        assert.ok(result.readiness.every((status) => status === 1));
      } finally {
        chunks.dispose();
      }
    });
  }
}

test('GeoZarr uses parsed placement and preserves irregular descending depths without collection requirements', async () => {
  const data = fixture();

  data.add('values', ['depth', 'y', 'x'], [3, 1, 2], [1, 1, 2], ([z, , x]) => z * 10 + x, {
    'proj:code': 'EPSG:4326',
    'spatial:dimensions': ['y', 'x'],
    'spatial:shape': [1, 2],
    'spatial:transform': [1, 0.25, 50, 0.1, -1, 10],
    'spatial:registration': 'node',
  });

  data.add('depth', ['depth'], [3], [3], ([z]) => [1, 2, 5][z], {
    standard_name: 'depth',
    units: 'km',
  });

  const field = await data.field();
  const chunks = cache();

  try {
    const result = await prepareFieldGrid(field, { cache: chunks, region });

    assert.deepEqual([...result.vertical.centers], [-1000, -2000, -5000]);
    assert.deepEqual(result.horizontal.affine, [1, 0.25, 50, 0.1, -1, 10]);
    assert.equal(result.horizontal.crs.code, 'EPSG:4326');
    assert.equal(result.verticalSampling, 'native');
    assert.equal('geometry' in result, false);
  } finally {
    chunks.dispose();
  }
});

for (const nodeRegistration of [false, true]) {
  test(`affine selection preserves shear and ${nodeRegistration ? 'node' : 'pixel'} registration`, async () => {
    const data = fixture();

    data.add('values', ['z', 'y', 'x'], [2, 4, 6], [1, 2, 2], ([z, y, x]) => z * 100 + y * 10 + x, {
      'proj:code': 'EPSG:3857',
      'spatial:dimensions': ['y', 'x'],
      'spatial:shape': [4, 6],
      'spatial:transform': [2, 0.5, 100, 0.25, -3, 50],
      ...(nodeRegistration && { 'spatial:registration': 'node' }),
    });
    data.add('z', ['z'], [2], [2], ([z]) => z * 10, { axis: 'Z', units: 'm' });

    const field = await data.field();
    const chunks = cache();

    try {
      const grid = await prepareFieldGrid(field, {
        cache: chunks,
        region: { start: [1, 1, 0], end: [6, 4, 2], step: [2, 2, 1] },
      });

      assert.deepEqual(grid.dimensions, [3, 2, 2]);
      assert.deepEqual(
        grid.horizontal.affine,
        nodeRegistration ? [4, 1, 102.5, 0.5, -6, 47.25] : [4, 1, 103.75, 0.5, -6, 45.875],
      );
      assert.deepEqual([...grid.values], [11, 13, 15, 31, 33, 35, 111, 113, 115, 131, 133, 135]);
    } finally {
      chunks.dispose();
    }
  });
}

test('striding and adjacent regions keep their physical centers fixed', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [1, 1, 6], [1, 1, 2], ([, , x]) => x);

  const field = await data.field('values', { axes: ['z', 'y', 'x'] });
  const chunks = cache();

  try {
    const left = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region: { start: [0, 0, 0], end: [4, 1, 1], step: [2, 1, 1] },
    });
    const right = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region: { start: [2, 0, 0], end: [6, 1, 1], step: [2, 1, 1] },
    });

    assert.deepEqual([...left.values], [0, 2]);
    assert.deepEqual([...right.values], [2, 4]);
    assert.equal(left.horizontal.affine[2] + left.horizontal.affine[0], right.horizontal.affine[2]);
  } finally {
    chunks.dispose();
  }
});

test('plain placement retains regular cell geometry for a single selected Z sample', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [3, 1, 2], [1, 1, 2], ([z, , x]) => z * 10 + x);

  const field = await data.field('values', { axes: ['z', 'y', 'x'] });
  const chunks = cache();

  try {
    const result = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region: { start: [0, 0, 1], end: [2, 1, 2] },
    });

    assert.deepEqual([...result.vertical.centers], [-15]);
    assert.deepEqual(result.vertical.regular, { origin: -20, spacing: 10, count: 1 });

    const sampled = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region,
      vertical: { origin: -25, spacing: 10, count: 2 },
    });

    assert.equal(sampled.verticalSampling, 'linear');
    assert.deepEqual([...sampled.values], [5, 6, 15, 16]);
    assert.deepEqual(sampled.vertical.regular, { origin: -25, spacing: 10, count: 2 });
  } finally {
    chunks.dispose();
  }
});

test('collapsed target and plain placement axes fail before scalar reads', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [3, 1, 2], [1, 1, 2], () => 1);

  const field = await data.field('values', { axes: ['z', 'y', 'x'] });
  const chunks = cache();

  try {
    await assert.rejects(
      prepareFieldGrid(field, {
        cache: chunks,
        placement,
        region,
        vertical: { origin: 1e20, spacing: 1, count: 2 },
      }),
      /distinct|precision/,
    );
    await assert.rejects(
      prepareFieldGrid(field, {
        cache: chunks,
        region,
        placement: { origin: [0, 0, 1e20], spacing: [1, 1, 1] },
      }),
      /distinct|precision/,
    );

    assert.ok(data.reads.every((path) => !path.includes('/c/')));
  } finally {
    chunks.dispose();
  }
});

test('non-finite GeoZarr determinants cannot pass placement validation', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [3, 1, 2], [1, 1, 2], () => 1, {
    'proj:code': 'EPSG:4326',
    'spatial:dimensions': ['y', 'x'],
    'spatial:shape': [1, 2],
    'spatial:transform': [1e308, 1e308, 0, 1e308, 1e308, 0],
  });

  data.add('height', ['z'], [3], [3], ([z]) => z, { units: 'm', positive: 'up' });

  const field = await data.field('values', { verticalCoordinates: 'height' });
  const chunks = cache();

  try {
    await assert.rejects(prepareFieldGrid(field, { cache: chunks, region }), /invertible/);

    assert.ok(data.reads.every((path) => !path.includes('/c/')));
  } finally {
    chunks.dispose();
  }
});

test('vertical boundary attributes and named dimensions must agree with their coordinate', async () => {
  for (const [names, attrs] of [
    [['z', 'vertex'], { positive: 'up' }],
    [['other', 'vertex'], {}],
    [['z', 'vertex'], { standard_name: 'height' }],
  ]) {
    const data = fixture();

    data.add('values', ['z', 'y', 'x'], [2, 1, 2], [1, 1, 2], () => 1);
    data.add('height', ['z'], [2], [2], ([z]) => z * 2 + 1, {
      units: 'm',
      positive: 'down',
      standard_name: 'depth',
      bounds: 'bounds',
    });

    data.add('bounds', names, [2, 2], [2, 2], ([z, vertex]) => z * 2 + vertex * 2, attrs);

    const field = await data.field('values', {
      axes: ['z', 'y', 'x'],
      verticalCoordinates: 'height',
    });
    const chunks = cache();

    try {
      await assert.rejects(
        prepareFieldGrid(field, {
          cache: chunks,
          placement,
          region: { start: [0, 0, 0], end: [2, 1, 2] },
        }),
        /bounds|boundary/i,
      );

      assert.ok(data.reads.every((path) => !path.startsWith('/values/c/')));
    } finally {
      chunks.dispose();
    }
  }
});

test('a direction override applies to both centers and matching stored boundary metadata', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [2, 1, 1], [1, 1, 1], ([z]) => z * 10 + 10);
  data.add('height', ['z'], [2], [2], ([z]) => z * 2 + 1, {
    units: 'm',
    positive: 'down',
    bounds: 'bounds',
  });

  data.add('bounds', ['z', 'vertex'], [2, 2], [2, 2], ([z, vertex]) => z * 2 + vertex * 2, {
    units: 'm',
    positive: 'down',
  });

  const field = await data.field('values', {
    axes: ['z', 'y', 'x'],
    verticalCoordinates: 'height',
    verticalPositive: 'up',
  });
  const chunks = cache();

  try {
    const result = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region: { start: [0, 0, 0], end: [1, 1, 2] },
      vertical: { origin: 0, spacing: 1, count: 4 },
    });

    assert.deepEqual([...result.values], [10, 10, 20, 20]);
  } finally {
    chunks.dispose();
  }
});

test('regular vertical sampling preserves unread and missing states in progress snapshots', async (context) => {
  let tick = 0;

  context.mock.method(performance, 'now', () => (tick += 100));

  const data = fixture();

  data.add(
    'values',
    ['z', 'y', 'x'],
    [3, 1, 2],
    [1, 1, 2],
    ([z, , x]) => (x === 1 && z === 1 ? -9 : z * 10),
    { _FillValue: -9 },
  );

  data.add('height', ['z'], [3], [3], ([z]) => z * 10, { units: 'm', axis: 'Z' });

  const field = await data.field('values', {
    axes: ['z', 'y', 'x'],
    verticalCoordinates: 'height',
  });
  const chunks = cache();
  const snapshots = [];

  try {
    const result = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region,
      vertical: { origin: -2.5, spacing: 5, count: 5 },
      onProgress: (grid) => snapshots.push(grid),
    });

    assert.deepEqual([...result.values], [0, 0, 5, NaN, 10, NaN, 15, NaN, 20, 20]);
    assert.equal(snapshots[0].readiness[2], 0);
    assert.equal(snapshots[1].readiness[3], 2);
    assert.equal(
      snapshots[1].readiness[7],
      2,
      'known missing dominates an unread interpolation neighbor',
    );

    assert.deepEqual([...snapshots[0].values], [0, 0, NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN]);
    assert.deepEqual(snapshots.at(-1).values, result.values);
    assert.deepEqual(snapshots.at(-1).readiness, result.readiness);
    assert.notEqual(snapshots.at(-1).values, result.values);
    assert.deepEqual([...result.vertical.centers], [0, 5, 10, 15, 20]);
  } finally {
    chunks.dispose();
  }
});

test('per-column physical heights use fixed time selections and retain coordinate gaps', async () => {
  const data = fixture();

  data.add(
    'values',
    ['time', 'level', 'y', 'x'],
    [2, 3, 1, 2],
    [2, 1, 1, 2],
    ([t, z, , x]) => t * 100 + z * 10 + x,
  );

  data.add(
    'height',
    ['time', 'level', 'y', 'x'],
    [2, 3, 1, 2],
    [2, 3, 1, 2],
    ([t, z, , x]) => (x === 1 && z === 1 ? -999 : z * 10 + t * 5 + x * 2),
    { standard_name: 'height', units: 'm', _FillValue: -999 },
  );

  const field = await data.field('values', {
    axes: ['time', 'z', 'y', 'x'],
    verticalDimension: 'level',
    verticalCoordinates: 'height',
  });
  const chunks = cache();

  try {
    const result = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region,
      selection: { 0: 1 },
      vertical: { origin: 2.5, spacing: 5, count: 5 },
    });

    assert.deepEqual([...result.values], [100, NaN, 105, NaN, 110, NaN, 115, NaN, 120, NaN]);

    const native = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region,
      selection: { 0: 1 },
    });

    assert.equal(native.vertical.layout, 'columns');
    assert.deepEqual([...native.vertical.centers], [5, 7, 15, NaN, 25, 27]);
    assert.equal(native.readiness[3], 2);
  } finally {
    chunks.dispose();
  }
});

test('native interval boundaries are preserved and regular sampling leaves declared gaps missing', async () => {
  const data = fixture();

  data.add('values', ['depth', 'y', 'x'], [2, 1, 1], [1, 1, 1], ([z]) => [10, 20][z]);
  data.add('depth', ['depth'], [2], [2], ([z]) => [1, 4][z], {
    units: 'm',
    standard_name: 'depth',
    bounds: 'bounds',
  });

  data.add(
    'bounds',
    ['depth', 'vertex'],
    [2, 2],
    [2, 2],
    ([z, v]) =>
      [
        [0, 2],
        [3, 5],
      ][z][v],
  );

  const field = await data.field('values', { axes: ['z', 'y', 'x'], verticalCoordinates: 'depth' });
  const chunks = cache();
  const request = { cache: chunks, placement, region: { start: [0, 0, 0], end: [1, 1, 2] } };

  try {
    const native = await prepareFieldGrid(field, request);

    assert.deepEqual([...native.vertical.bounds], [-0, -2, -3, -5]);

    const result = await prepareFieldGrid(field, {
      ...request,
      vertical: { origin: -5, spacing: 1, count: 5 },
    });

    assert.deepEqual([...result.values], [20, 20, NaN, 10, 10]);
    assert.equal(result.verticalSampling, 'interval');

    const edges = await prepareFieldGrid(field, {
      ...request,
      vertical: { origin: -5.5, spacing: 1, count: 6 },
    });

    assert.deepEqual(
      [...edges.values],
      [20, 20, NaN, 10, 10, NaN],
      'intervals use lower-inclusive and upper-exclusive physical bounds',
    );
  } finally {
    chunks.dispose();
  }
});

test('allocation caps and invalid selections fail before any source chunks are read', async () => {
  const data = fixture();

  data.add('values', ['time', 'z', 'y', 'x'], [2, 3, 1, 2], [1, 1, 1, 2], () => 1);

  const field = await data.field('values', { axes: ['time', 'z', 'y', 'x'] });
  const chunks = cache();
  const request = { cache: chunks, placement, region, selection: { 0: 0 } };

  try {
    for (const invalid of [
      { maxCells: 5 },
      { maxCells: 5, vertical: { origin: 0, spacing: 1, count: 1 } },
      { maxBytes: 1 },
      { selection: {} },
      { selection: { 0: 2 } },
      { selection: { 0: 0, 1: 0 } },
      { region: { start: [0, 0, 0], end: [3, 1, 3] } },
      { vertical: { origin: 0, spacing: 0, count: 3 } },
      { priority: Infinity },
      { placement: { origin: [0, 0, 0], spacing: [1, 1, 0] } },
    ]) {
      await assert.rejects(prepareFieldGrid(field, { ...request, ...invalid }));
    }

    assert.ok(data.reads.every((path) => !path.includes('/c/')));
  } finally {
    chunks.dispose();
  }
});

test('plain fields require placement and unsupported vertical coordinates are not treated as indices', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [3, 1, 2], [1, 1, 2], () => 1);
  data.add('height', ['z'], [3], [3], ([z]) => [1, 1, 2][z], { units: 'm', axis: 'Z' });

  const field = await data.field('values', {
    axes: ['z', 'y', 'x'],
    verticalCoordinates: 'height',
  });
  const chunks = cache();

  try {
    await assert.rejects(prepareFieldGrid(field, { cache: chunks, region }), /explicit placement/);
    await assert.rejects(
      prepareFieldGrid(field, { cache: chunks, region, placement }),
      /strictly monotonic/,
    );

    assert.ok(data.reads.every((path) => !path.startsWith('/values/c/')));
  } finally {
    chunks.dispose();
  }
});

test('cancelling one preparation preserves another preparation sharing native reads', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [1, 1, 2], [1, 1, 2], ([, , x]) => x + 1);

  const field = await data.field('values', { axes: ['z', 'y', 'x'] });
  const chunks = cache();
  const controller = new AbortController();
  const request = { cache: chunks, region: { start: [0, 0, 0], end: [2, 1, 1] }, placement };
  const originalGet = data.store.get;
  let finish, transportSignal;

  data.store.get = async (path, options) => {
    if (path.includes('/c/')) {
      transportSignal = options.signal;
      await new Promise((resolve) => {
        finish = resolve;
      });
    }

    return originalGet(path, options);
  };

  try {
    const first = assert.rejects(
      prepareFieldGrid(field, { ...request, signal: controller.signal }),
      /left preparation/,
    );
    const kept = prepareFieldGrid(field, request);

    for (let attempt = 0; attempt < 100 && !finish; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }

    assert.ok(finish);
    controller.abort(new Error('left preparation'));
    await first;
    assert.equal(transportSignal.aborted, false);
    finish();

    assert.deepEqual([...(await kept).values], [1, 2]);

    const again = await prepareFieldGrid(field, request);

    assert.deepEqual([...again.values], [1, 2]);
    assert.equal(data.reads.filter((path) => path.includes('/c/')).length, 1);
  } finally {
    chunks.dispose();
  }
});

for (const geo of [false, true]) {
  test(`${geo ? 'GeoZarr' : 'plain Zarr'} preparation uses the same path through Icechunk storage`, async (context) => {
    const data = fixture();
    const attrs = geo
      ? {
          'proj:code': 'EPSG:3857',
          'spatial:dimensions': ['y', 'x'],
          'spatial:shape': [1, 2],
          'spatial:transform': [2, 0, 10, 0, -3, 20],
        }
      : {};

    data.add('values', ['z', 'y', 'x'], [3, 1, 2], [1, 1, 2], ([z, , x]) => z * 2 + x, attrs);
    data.add('height', ['z'], [3], [3], ([z]) => z * 10, { units: 'm', positive: 'up' });
    context.mock.method(IcechunkStore, 'open', async () => ({
      ...data.store,
      listNodes: () => [],
    }));

    const store = await openZarrStore('https://fixture.test/data.icechunk');
    const node = await openZarrField(store, { field: 'values' });

    const field = await readFieldMetadata(node, {
      ...(geo ? {} : { axes: ['z', 'y', 'x'] }),
      verticalCoordinates: 'height',
    });
    const chunks = cache();

    try {
      const result = await prepareFieldGrid(field, {
        cache: chunks,
        region,
        ...(geo ? {} : { placement }),
      });

      assert.deepEqual([...result.values], [0, 1, 2, 3, 4, 5]);
      assert.deepEqual([...result.vertical.centers], [0, 10, 20]);
    } finally {
      chunks.dispose();
    }
  });
}

test('plain placement preserves unequal vertical intervals before regular sampling', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [3, 1, 1], [3, 1, 1], ([z]) => z + 1);

  const field = await data.field('values', { axes: ['z', 'y', 'x'] });
  const chunks = cache();
  const placement = {
    origin: [0, 0, 0],
    spacing: [1, 1, -1],
  };
  const options = {
    cache: chunks,
    placement,
    verticalBounds: [
      [0, -0.05],
      [-0.05, -0.15],
      [-0.15, -0.3],
    ],
    region: { start: [0, 0, 0], end: [1, 1, 3] },
  };

  try {
    const native = await prepareFieldGrid(field, options);

    assert.deepEqual([...native.vertical.bounds], [0, -0.05, -0.05, -0.15, -0.15, -0.3]);
    assert.deepEqual([...native.values], [1, 2, 3]);

    const sampled = await prepareFieldGrid(field, {
      ...options,
      vertical: { origin: 0, spacing: -0.05, count: 6 },
    });

    assert.deepEqual([...sampled.values], [1, 2, 2, 3, 3, 3]);
    assert.equal(sampled.verticalSampling, 'interval');

    for (const verticalBounds of [
      [[0, -1]],
      [
        [0, -1],
        [-0.5, -2],
        [-2, -3],
      ],
      [
        [0, NaN],
        [-1, -2],
        [-2, -3],
      ],
    ]) {
      await assert.rejects(
        prepareFieldGrid(field, {
          ...options,
          verticalBounds,
        }),
        /one pair|not overlap|finite/,
      );
    }
  } finally {
    chunks.dispose();
  }
});

/** A scalar overview has fewer samples but its measured footprint stays on the native grid. */
function coverageFixture() {
  const data = fixture();
  const path = 'survey';
  const metadata = {
    'proj:code': 'EPSG:3857',
    'spatial:dimensions': ['y', 'x'],
    'spatial:registration': 'pixel',
    'spatial:shape': [4, 8],
    'spatial:transform': [100, 0, 0, 0, -100, 400],
    multiscales: {
      layout: [
        { asset: '0', 'spatial:shape': [4, 8], 'spatial:transform': [100, 0, 0, 0, -100, 400] },
        { asset: '1', 'spatial:shape': [1, 2], 'spatial:transform': [400, 0, 0, 0, -400, 400] },
      ],
    },
  };
  data.files.set(
    '/survey/zarr.json',
    encode({ zarr_format: 3, node_type: 'group', attributes: metadata }),
  );
  data.add(`${path}/0`, ['z', 'y', 'x'], [2, 4, 8], [2, 2, 4], () => 0.25);
  data.add(`${path}/1`, ['z', 'y', 'x'], [2, 1, 2], [2, 1, 2], () => 0.75);
  data.add(`${path}/z`, ['z'], [2], [2], ([z]) => z * 10 - 15, { units: 'm', positive: 'up' });
  data.add(
    `${path}/validity`,
    ['z', 'y', 'x'],
    [2, 4, 8],
    [2, 2, 4],
    ([, , x]) => (x === 3 || x === 4 ? 0 : 1),
    {},
    'uint8',
  );
  data.add(`${path}/ground`, ['y', 'x'], [4, 8], [2, 4], ([, x]) => 10000 + x * 100, {
    units: 'cm',
    positive: 'up',
    actual_range: [10000, 10700],
  });

  return {
    ...data,
    options: {
      field: path,
      verticalCoordinates: `${path}/z`,
      validity: `${path}/validity`,
      groundElevation: `${path}/ground`,
    },
  };
}

test('scalar overviews keep native mask gaps and local ground heights for cells', async () => {
  const data = coverageFixture();
  const reader = await openZarrGridReader(data.store, data.options);

  try {
    const grid = await reader.read(0);
    const meshes = await prepareGridCells(grid, 4, [0, 1]);
    const native = meshes[0].grid;

    assert.deepEqual(grid.dimensions, [2, 1, 2]);
    assert.deepEqual(native.dimensions, [8, 4, 2]);
    assert.deepEqual([...native.ground.slice(0, 8)], [100, 101, 102, 103, 104, 105, 106, 107]);
    for (let z = 0; z < 2; z++) {
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 8; x++) {
          const value = cellValue(native, x, y, z);
          assert.equal(Number.isFinite(value), x !== 3 && x !== 4);
          if (Number.isFinite(value)) {
            assert.equal(value, 0.75);
          }
        }
      }
    }
    assert.deepEqual([...grid.vertical.centers], [-15, -5]);
    assert.ok(!data.reads.some((path) => path.startsWith('/survey/0/c/')));
  } finally {
    reader.dispose();
  }
});

test('coverage excludes earlier measured samples before category filtering and can be deselected', async () => {
  const data = coverageFixture();
  const owner = await openZarrGridReader(data.store, data.options);
  const reader = await openZarrGridReader(data.store, data.options);

  try {
    const masked = await reader.read(0, { excludeSources: [owner] });
    assert.ok(masked.readiness.every((status) => status === 2));
    assert.equal((await prepareGridCells(masked, 4, [0, 1])).length, 0);
    const unmasked = await reader.read(0);
    assert.ok((await prepareGridCells(unmasked, 4, [0, 1])).some((mesh) => mesh.count > 0));
  } finally {
    owner.dispose();
    reader.dispose();
  }
});

test('shared source caches remain usable after a borrowing field is disposed', async () => {
  const data = coverageFixture();
  const shared = new SourceChunkCache({ maxBytes: 1024 * 1024 });
  const first = await openZarrGridReader(data.store, { ...data.options, cache: shared });
  const second = await openZarrGridReader(data.store, { ...data.options, cache: shared });

  try {
    await first.read(0);
    first.dispose();
    assert.ok((await second.read(0)).readiness.some((status) => status === 1));
  } finally {
    first.dispose();
    second.dispose();
    shared.dispose();
  }
});

test('coverage helper dimensions are checked before accepting misaligned masks', async () => {
  const data = coverageFixture();
  data.add('survey/validity', ['z', 'y', 'x'], [2, 4, 7], [2, 2, 4], () => 1, {}, 'uint8');
  const reader = await openZarrGridReader(data.store, data.options);

  try {
    await assert.rejects(reader.read(0), /Coverage shape/);
  } finally {
    reader.dispose();
  }
});

test('an empty camera selection reads neither scalar nor coverage chunks', async () => {
  const data = coverageFixture();
  const reader = await openZarrGridReader(data.store, data.options);

  try {
    const grid = await reader.read(0, { readRegions: [] });
    assert.ok(grid.readiness.every((status) => status === 0));
    assert.ok(!data.reads.some((path) => /\/(?:validity|ground|0|1)\/c\//.test(path)));
  } finally {
    reader.dispose();
  }
});

test('ground range uses the same physical units as prepared cells', async () => {
  const data = coverageFixture();
  const view = await openZarrGridViewReader(data.store, { ...data.options, adaptive: true });

  try {
    assert.deepEqual(view.groundRange, [100, 107]);
  } finally {
    view.dispose();
  }
});

test('a missing overview-center mask does not erase neighboring measured native cells', async () => {
  const data = coverageFixture();
  data.add(
    'survey/validity',
    ['z', 'y', 'x'],
    [2, 4, 8],
    [2, 2, 4],
    ([, , x]) => (x === 2 || x === 6 ? 0 : 1),
    {},
    'uint8',
  );
  const reader = await openZarrGridReader(data.store, data.options);

  try {
    const grid = await reader.read(0);
    assert.ok(grid.values.every(Number.isNaN));
    const meshes = await prepareGridCells(grid, 4, [0, 1]);
    assert.ok(meshes.some((mesh) => mesh.count > 0));
    assert.equal(cellValue(meshes[0].grid, 1, 0, 0), 0.75);
    assert.ok(Number.isNaN(cellValue(meshes[0].grid, 2, 0, 0)));
  } finally {
    reader.dispose();
  }
});

/** Two overlapping fields with heights that change between time steps. */
async function overlapFixture() {
  const data = fixture();
  const axes = ['time', 'z', 'y', 'x'];
  const shape = [2, 2, 1, 2];
  const chunks = [1, 2, 1, 2];
  data.add('owner', axes, shape, chunks, () => 0.25);
  data.add('target', axes, shape, chunks, () => 0.75);
  data.add('validity', axes, shape, chunks, () => 1, {}, 'uint8');
  data.add('height', ['time', 'z'], [2, 2], [1, 2], ([time, z]) => time * 100 + z * 10, {
    units: 'm',
    positive: 'up',
  });
  const layout = { axes, origin: [0, 1, 0], spacing: [1, -1, 1] };
  const owner = await openZarrGridReader(data.store, {
    field: 'owner',
    layout,
    validity: 'validity',
    verticalCoordinates: 'height',
  });
  const target = await openZarrGridReader(data.store, { field: 'target', layout });

  return { ...data, owner, target };
}

test('overlap coordinates survive cache eviction and follow time selection', async () => {
  const { owner, target, reads } = await overlapFixture();

  try {
    for (const frameIndex of [0, 1]) {
      for (let read = 0; read < 2; read++) {
        owner.cache.clear();
        target.cache.clear();
        const grid = await target.read(frameIndex, { excludeSources: [owner] });
        assert.ok(
          frameIndex === 0 ? grid.values.every(Number.isNaN) : grid.values.every(Number.isFinite),
          'Overlap filtering must use the heights belonging to the selected frame',
        );
      }

      assert.equal(
        reads.filter((path) => path === `/height/c/${frameIndex}/0`).length,
        1,
        'Overlap checks must reuse the height coordinates after source chunks are cleared',
      );
    }
  } finally {
    owner.dispose();
    target.dispose();
  }
});

test('overlap coordinate reads support cancellation and retry after failure', async () => {
  const { store, owner, target } = await overlapFixture();
  const original = store.get;
  let release;
  let started;
  let heightReads = 0;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const requested = new Promise((resolve) => {
    started = resolve;
  });
  store.get = async (path, options) => {
    if (path === '/height/c/0/0') {
      heightReads++;

      if (heightReads === 1) {
        started();
        await held;
        throw new Error('Coordinate read failed');
      }
    }

    return original(path, options);
  };
  const controller = new AbortController();
  const first = target.read(0, { excludeSources: [owner], signal: controller.signal });

  try {
    await requested;
    const shared = target.read(0, { excludeSources: [owner] });
    await setImmediate();
    controller.abort();
    await assert.rejects(first, { name: 'AbortError' });

    const rejected = assert.rejects(shared, /Coordinate read failed/);
    release();
    await rejected;

    const grid = await target.read(0, { excludeSources: [owner] });
    assert.ok(grid.values.every(Number.isNaN));
    assert.equal(heightReads, 2, 'Retry the failed read rather than keeping its rejected promise');
  } finally {
    release();
    owner.dispose();
    target.dispose();
  }
});

test('cancelling a helper metadata wait keeps the shared opening usable', async () => {
  const data = coverageFixture();
  const reader = await openZarrGridReader(data.store, data.options);
  const original = data.store.get;
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  data.store.get = async (path, options) => {
    if (path === '/survey/ground/zarr.json') {
      await held;
    }
    return original(path, options);
  };
  const controller = new AbortController();
  const first = reader.getGroundRange(controller.signal);
  controller.abort();

  try {
    await assert.rejects(first, { name: 'AbortError' });
    release();
    assert.deepEqual(await reader.getGroundRange(), [100, 107]);
  } finally {
    release();
    reader.dispose();
  }
});

test('changing an excluded source invalidates the view even when its array path is unchanged', async () => {
  const data = coverageFixture();
  const empty = coverageFixture();
  empty.add('survey/validity', ['z', 'y', 'x'], [2, 4, 8], [2, 2, 4], () => 0, {}, 'uint8');
  const owner = await openZarrGridReader(data.store, data.options);
  const otherOwner = await openZarrGridReader(empty.store, empty.options);
  const view = await openZarrGridViewReader(data.store, data.options);
  const options = {
    volumeToClip: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, -1, -1, -1, 1],
    signal: new AbortController().signal,
  };

  try {
    const hidden = await view.readPrepared(0, { ...options, excludeSources: [owner] });
    const shown = await view.readPrepared(0, { ...options, excludeSources: [otherOwner] });
    assert.ok(hidden.values.every(Number.isNaN));
    assert.ok(shown.values.some(Number.isFinite));
  } finally {
    view.dispose();
    owner.dispose();
    otherOwner.dispose();
  }
});

test('native mask and ground chunks use the same position priority as scalar reads', async () => {
  const data = coverageFixture();
  const shared = new SourceChunkCache({ maxBytes: 1024 * 1024, maxRequests: 1 });
  const reader = await openZarrGridReader(data.store, { ...data.options, cache: shared });

  try {
    await reader.read(0, {
      priorityForPosition: (x, y) => Math.abs(x - 600) + Math.abs(y - 100),
    });
    assert.equal(
      data.reads.find((path) => path.includes('/validity/c/')),
      '/survey/validity/c/0/1/1',
    );
    assert.equal(
      data.reads.find((path) => path.includes('/ground/c/')),
      '/survey/ground/c/1/1',
    );
  } finally {
    reader.dispose();
    shared.dispose();
  }
});

test('native helper arrays share the preparation budget and fail before reading oversized coverage', async () => {
  const data = coverageFixture();
  const reader = await openZarrGridReader(data.store, { ...data.options, maxBytes: 320 });

  try {
    await assert.rejects(reader.read(0), /exceed maxBytes/);
    assert.ok(!data.reads.some((path) => /\/(?:validity|ground|0|1)\/c\//.test(path)));
  } finally {
    reader.dispose();
  }
});

test('pinning a scalar overview still uses the finest validity and ground grid', async () => {
  const data = coverageFixture();
  const reader = await openZarrGridReader(data.store, { ...data.options, levelPath: '1' });

  try {
    const grid = await reader.read(0);
    const meshes = await prepareGridCells(grid, 4, [0, 1]);
    assert.deepEqual(grid.dimensions, [2, 1, 2]);
    assert.deepEqual(meshes[0].grid.dimensions, [8, 4, 2]);
    assert.equal(meshes[0].grid.ground[0], 100);
    assert.ok(Number.isNaN(cellValue(meshes[0].grid, 3, 0, 0)));
  } finally {
    reader.dispose();
  }
});

test('geographic native masks keep row placement and measured gaps', async () => {
  const data = coverageFixture();
  const group = JSON.parse(new TextDecoder().decode(data.files.get('/survey/zarr.json')));
  group.attributes['proj:code'] = 'EPSG:4326';
  group.attributes['spatial:transform'] = [1, 0, -4, 0, -1, 2];
  group.attributes.multiscales.layout[0]['spatial:transform'] = [1, 0, -4, 0, -1, 2];
  group.attributes.multiscales.layout[1]['spatial:transform'] = [4, 0, -4, 0, -4, 2];
  data.files.set('/survey/zarr.json', encode(group));
  const reader = await openZarrGridReader(data.store, data.options);

  try {
    const meshes = await prepareGridCells(await reader.read(0), 4, [0, 1]);
    assert.equal(meshes.length, 4);
    assert.ok(meshes.every((mesh) => mesh.grid.dimensions[1] === 1));
    assert.ok(meshes.every((mesh) => Number.isNaN(cellValue(mesh.grid, 3, 0, 0))));
    assert.ok(meshes.every((mesh) => cellValue(mesh.grid, 2, 0, 0) === 0.75));
  } finally {
    reader.dispose();
  }
});

test('native coverage preserves irregular physical height intervals', async () => {
  const data = coverageFixture();
  data.add('survey/0', ['z', 'y', 'x'], [3, 4, 8], [3, 2, 4], () => 0.25);
  data.add('survey/1', ['z', 'y', 'x'], [3, 1, 2], [3, 1, 2], () => 0.75);
  data.add('survey/z', ['z'], [3], [3], ([z]) => [-20, -12, -2][z], { units: 'm', positive: 'up' });
  data.add('survey/validity', ['z', 'y', 'x'], [3, 4, 8], [3, 2, 4], () => 1, {}, 'uint8');
  const reader = await openZarrGridReader(data.store, data.options);

  try {
    const meshes = await prepareGridCells(await reader.read(0), 4, [0, 1]);
    assert.equal(meshes[0].grid.verticalBounds.layout, 'axis');
    assert.deepEqual([...meshes[0].grid.verticalBounds.values], [-24, -16, -16, -7, -7, 3]);
  } finally {
    reader.dispose();
  }
});

test('only measured native heights must fit float32 renderer coordinates', async () => {
  for (const measured of [true, false]) {
    const data = coverageFixture();
    data.add(
      'survey/z',
      ['z'],
      [2],
      [2],
      ([z]) => 100000000 + z,
      { units: 'm', positive: 'up' },
      'float64',
    );
    data.add(
      'survey/validity',
      ['z', 'y', 'x'],
      [2, 4, 8],
      [2, 2, 4],
      () => (measured ? 1 : 0),
      {},
      'uint8',
    );
    const reader = await openZarrGridReader(data.store, data.options);

    try {
      const prepare = async () => prepareGridCells(await reader.read(0), 4, [0, 1]);

      if (measured) {
        await assert.rejects(prepare(), /float32 cell renderer/);
      } else {
        assert.deepEqual(await prepare(), []);
      }
    } finally {
      reader.dispose();
    }
  }
});

test('trimming empty native heights keeps physical placement and overview values unchanged', async () => {
  const data = coverageFixture();
  data.add(
    'survey/validity',
    ['z', 'y', 'x'],
    [2, 4, 8],
    [2, 2, 4],
    ([z, y, x]) => (z === 1 && y === 0 && x === 2 ? 1 : 0),
    {},
    'uint8',
  );
  const reader = await openZarrGridReader(data.store, data.options);

  try {
    const meshes = await prepareGridCells(await reader.read(0), 4, [0, 1]);
    assert.equal(meshes.length, 1);
    assert.equal(meshes[0].grid.dimensions[2], 1);
    assert.equal(meshes[0].grid.origin[2], -10);
    assert.equal(meshes[0].grid.spacing[2], 10);
    assert.equal(cellValue(meshes[0].grid, 2, 0, 0), 0.75);
    assert.equal(meshes[0].count, 1);
  } finally {
    reader.dispose();
  }
});

test('sparse native overview values keep their positions and valid zeroes', async () => {
  const data = coverageFixture();
  data.add(
    'survey/1',
    ['z', 'y', 'x'],
    [2, 1, 2],
    [2, 1, 2],
    ([z, , x]) =>
      [
        [0, 0.9],
        [0.3, 0.7],
      ][z][x],
  );
  data.add(
    'survey/validity',
    ['z', 'y', 'x'],
    [2, 4, 8],
    [2, 2, 4],
    ([z, y, x]) =>
      (z === 0 && y === 0 && x === 0) ||
      (z === 0 && y === 1 && x === 5) ||
      (z === 1 && y === 3 && x === 2)
        ? 1
        : 0,
    {},
    'uint8',
  );
  const reader = await openZarrGridReader(data.store, data.options);

  try {
    const meshes = await prepareGridCells(await reader.read(0), 10, [0, 1]);
    const grid = meshes[0].grid;
    assert.equal(cellValue(grid, 0, 0, 0), 0);
    assert.equal(cellValue(grid, 5, 1, 0), Math.fround(0.9));
    assert.equal(cellValue(grid, 2, 3, 1), Math.fround(0.3));
    assert.ok(Number.isNaN(cellValue(grid, 1, 0, 0)));
  } finally {
    reader.dispose();
  }
});

test('independent native regions read only their own coverage and keep their measured edges', async () => {
  const data = coverageFixture();
  const reader = await openZarrGridReader(data.store, data.options);
  try {
    const grid = await reader.read(0, {
      levelIndex: 1,
      region: { start: [1, 0, 0], end: [2, 1, 2] },
      nativeRegion: { start: [4, 0, 0], end: [8, 4, 2] },
    });
    assert.deepEqual(grid.nativeCoverage.dimensions, [4, 4, 2]);
    assert.ok(
      !data.reads.some((path) => path.endsWith('/validity/c/0/0/0')),
      'A neighboring native mask must not delay this region',
    );
    const meshes = await prepareGridCells(grid, 4, [0, 1]);
    const native = meshes[0].grid;
    assert.deepEqual([...native.ground.slice(0, 4)], [104, 105, 106, 107]);
    for (let z = 0; z < 2; z++) {
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          assert.equal(Number.isFinite(cellValue(native, x, y, z)), x !== 0);
        }
      }
    }
    assert.equal(grid.nativeCoverage.horizontal.affine[2], 450);
  } finally {
    reader.dispose();
  }
});

/** Two native footprints that read neighboring overview values. */
function nativeCellRegions() {
  return [0, 4].map((x) => ({
    id: String(x),
    nativeRegion: { start: [x, 0, 0], end: [x + 4, 4, 2] },
    region: { start: [x / 4, 0, 0], end: [x / 4 + 1, 1, 2] },
    levelIndex: 1,
    priority: x,
    min: [x / 8, 0, 0],
    max: [(x + 4) / 8, 1, 1],
  }));
}

function fullViewOptions(signal = new AbortController().signal) {
  return {
    signal,
    viewportSize: [800, 600],
    volumeToClip: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, -1, -1, -1, 1],
  };
}

test('native cell regions reuse meshes and reject late cancelled coverage without closing a borrowed source', async () => {
  const data = coverageFixture();
  const source = await openZarrGridReader(data.store, { ...data.options, adaptive: true });
  const view = await openZarrGridViewReader(source);
  const cells = new CellRegionLoading();
  const controller = new AbortController();
  let release;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  const get = data.store.get;
  data.store.get = async (path, options) => {
    if (path === '/survey/validity/c/0/0/0') {
      await blocked;
    }
    return get(path, options);
  };
  const plans = nativeCellRegions();
  const options = fullViewOptions(controller.signal);
  const style = { binCount: 4, valueRange: [0, 1], onUpdate() {}, onGridLoad() {} };
  const pending = cells.read(view, plans, 0, options, style);
  const cancelled = assert.rejects(pending, /changed view/);
  try {
    for (let attempt = 0; attempt < 100 && !cells.cells.length; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(cells.cells.length, 'A different region must display before the blocked mask');
    assert.ok(cells.cells.every((cell) => cell.mesh.grid.ground.every((height) => height >= 104)));
    controller.abort(new Error('changed view'));
    release();
    await cancelled;
    const signal = new AbortController().signal;
    const previous = cells.cells[0].mesh;
    const reads = data.reads.length;
    await cells.read(view, [plans[1]], 0, { ...options, signal }, style);
    assert.equal(cells.cells[0].mesh, previous, 'A completed unchanged region must keep its mesh');
    await cells.read(view, [plans[1]], 0, { ...options, signal }, { ...style, binCount: 8 });
    assert.equal(cells.cells[0].mesh.binCount, 8);
    assert.equal(data.reads.length, reads, 'Changing palette bins must reuse compact cell input');
    assert.ok(
      cells.cells.every((cell) => cell.mesh.grid.ground.every((height) => height >= 104)),
      'Cancelled regions cannot reappear',
    );
    cells.clear();
    view.dispose();
    assert.ok(
      (await source.read(0)).values.length,
      'A borrowed source remains usable after its view closes',
    );
  } finally {
    release();
    controller.abort();
    view.dispose();
    source.dispose();
  }
});

test('native regions retain coverage while a new area loads and reuse meshes when returning', async () => {
  const data = coverageFixture();
  const source = await openZarrGridReader(data.store, { ...data.options, adaptive: true });
  const view = await openZarrGridViewReader(source);
  const loading = new CellRegionLoading();
  const plans = nativeCellRegions();
  const options = fullViewOptions();
  const style = { binCount: 4, valueRange: [0, 1], onUpdate() {}, onGridLoad() {} };
  let release;
  try {
    await loading.read(view, [plans[0]], 0, options, style);
    const original = loading.cells[0].mesh;
    const get = data.store.get;
    const blocked = new Promise((resolve) => {
      release = resolve;
    });
    let requested = false;
    data.store.get = async (path, options) => {
      if (path === '/survey/validity/c/0/0/1') {
        requested = true;
        await blocked;
      }
      return get(path, options);
    };
    const pending = loading.read(view, [plans[1]], 0, options, style);
    for (let attempt = 0; attempt < 100 && !requested; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(requested, true);
    assert.equal(
      loading.cells[0].mesh,
      original,
      'The previous area must remain drawn while its replacement loads',
    );
    release();
    await pending;
    assert.ok(
      loading.cells.every((cell) => cell.mesh.grid.ground.every((height) => height >= 104)),
      'Old coverage must stop drawing after the new area is ready',
    );
    const reads = data.reads.length;
    await loading.read(view, [plans[0]], 0, options, style);
    assert.equal(loading.cells[0].mesh, original, 'Returning must reuse the already prepared mesh');
    assert.equal(data.reads.length, reads, 'Returning must not even repeat helper preparation');
    await loading.read(view, [plans[0]], 0, { ...options, exaggeration: 2 }, style);
    const stretched = loading.getDebugState(view);
    await loading.read(view, [plans[0]], 0, { ...options, exaggeration: 3 }, style);
    assert.notDeepEqual(
      loading.getDebugState(view).chunks[0].min,
      stretched.chunks[0].min,
      'Retained inspector bounds must follow new height exaggeration',
    );
  } finally {
    release?.();
    loading.clear();
    view.dispose();
    source.dispose();
  }
});

for (const icechunk of [false, true]) {
  test(`native region loading shares the preparation path for plain Zarr${icechunk ? ' through Icechunk' : ''}`, async (context) => {
    const data = fixture();
    data.add('values', ['z', 'y', 'x'], [2, 4, 8], [2, 2, 4], () => 0.5);
    data.add(
      'mask',
      ['z', 'y', 'x'],
      [2, 4, 8],
      [2, 2, 4],
      ([, , x]) => (x === 3 ? 0 : 1),
      {},
      'uint8',
    );
    context.mock.method(IcechunkStore, 'open', async () => ({
      ...data.store,
      listNodes: () => [],
    }));
    const store = icechunk ? await openZarrStore('https://fixture.test/data.icechunk') : data.store;
    const source = await openZarrGridReader(store, {
      field: 'values',
      validity: 'mask',
      adaptive: true,
      layout: { axes: ['z', 'y', 'x'], origin: [0, 4, -20], spacing: [1, -1, 10] },
    });
    const view = await openZarrGridViewReader(source);
    const loading = new CellRegionLoading();
    const options = fullViewOptions();
    try {
      const plans = view.selectCellRegions(options);
      assert.ok(plans.length);
      await loading.read(view, plans, 0, options, {
        binCount: 4,
        valueRange: [0, 1],
        onUpdate() {},
        onGridLoad() {},
      });
      assert.equal(loading.cells.length, 1);
      assert.equal(cellValue(loading.cells[0].mesh.grid, 3, 0, 0), NaN);
      assert.equal(cellValue(loading.cells[0].mesh.grid, 4, 0, 0), 0.5);
    } finally {
      loading.clear();
      view.dispose();
      source.dispose();
    }
  });
}

test('cancelling native refinement preserves the completed resolution for reuse', async () => {
  const data = coverageFixture();
  const source = await openZarrGridReader(data.store, { ...data.options, adaptive: true });
  const view = await openZarrGridViewReader(source);
  const loading = new CellRegionLoading();
  const plan = {
    id: 'left',
    nativeRegion: { start: [0, 0, 0], end: [4, 4, 2] },
    region: { start: [0, 0, 0], end: [1, 1, 2] },
    levelIndex: 1,
    priority: 0,
    min: [0, 0, 0],
    max: [0.5, 1, 1],
  };
  const options = fullViewOptions();
  const style = { binCount: 4, valueRange: [0, 1], onUpdate() {}, onGridLoad() {} };
  const controller = new AbortController();
  let release;
  try {
    await loading.read(view, [plan], 0, options, style);
    const original = loading.cells[0].mesh;
    const get = data.store.get;
    let requested = false;
    const blocked = new Promise((resolve) => {
      release = resolve;
    });
    data.store.get = async (path, options) => {
      if (path === '/survey/0/c/0/0/0') {
        requested = true;
        await blocked;
      }
      return get(path, options);
    };
    const fine = { ...plan, levelIndex: 0, region: { start: [0, 0, 0], end: [4, 4, 2] } };
    const pending = assert.rejects(
      loading.read(view, [fine], 0, { ...options, signal: controller.signal }, style),
      /camera moved/,
    );
    for (let attempt = 0; attempt < 100 && !requested; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(requested, true);
    assert.equal(loading.cells[0].mesh, original);
    controller.abort(new Error('camera moved'));
    const reads = data.reads.length;
    const returning = loading.read(view, [plan], 0, options, style);
    release();
    await Promise.all([pending, returning]);
    assert.equal(loading.cells[0].mesh, original);
    assert.equal(
      data.reads.length,
      reads,
      'A cancelled refinement must not discard its completed overview',
    );
    assert.equal(loading.plans.get(plan.id).levelIndex, 1);
    assert.equal(
      loading.getDebugState(view).chunks.find((region) => region.id === plan.id).status,
      'cached',
      'An older cancellation must not recolor a region reused by the current view',
    );
  } finally {
    controller.abort();
    release?.();
    loading.clear();
    view.dispose();
    source.dispose();
  }
});

test('ground-only helpers keep physical heights that vary by column', async () => {
  const data = fixture();
  data.add('values', ['z', 'y', 'x'], [2, 1, 2], [2, 1, 2], () => 0.5);
  data.add('heights', ['z', 'y', 'x'], [2, 1, 2], [2, 1, 2], ([z, , x]) => -10 + z * 10 + x, {
    units: 'm',
    positive: 'up',
  });
  data.add('ground', ['y', 'x'], [1, 2], [1, 2], () => 100, {
    units: 'm',
    positive: 'up',
    actual_range: [100, 100],
  });
  const reader = await openZarrGridReader(data.store, {
    field: 'values',
    layout: { axes: ['z', 'y', 'x'], origin: [0, 1, 0], spacing: [1, -1, 1] },
    verticalCoordinates: 'heights',
    groundElevation: 'ground',
  });

  try {
    const grid = await reader.read(0);
    assert.equal(grid.vertical.layout, 'columns');
    assert.deepEqual([...grid.vertical.centers], [-10, -9, 0, 1]);
    assert.deepEqual([...grid.ground], [100, 100]);
    const meshes = await prepareGridCells(grid, 4, [0, 1]);
    assert.equal(meshes.length, 1);
    assert.deepEqual([...meshes[0].grid.ground], [100, 100]);
    assert.deepEqual([...meshes[0].grid.verticalBounds.values], [-15, -5, -14, -4, -5, 5, -4, 6]);
  } finally {
    reader.dispose();
  }
});
