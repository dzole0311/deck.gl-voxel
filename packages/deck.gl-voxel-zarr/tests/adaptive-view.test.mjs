import assert from 'node:assert/strict';
import test from 'node:test';
import { getCellMeshBounds } from 'deck.gl-voxel';
import {
  openZarrGridReader,
  openZarrGridViewReader,
  prepareGridCells,
  prepareGridVolume,
} from '../dist/index.js';
import { selectResolution, visibleGridBounds } from '../dist/viewport-loading/select-grid-view.js';

function metadata(shape, chunks, dimensions, attributes = {}, dataType = 'float32') {
  return {
    zarr_format: 3,
    node_type: 'array',
    shape,
    dimension_names: dimensions,
    data_type: dataType,
    chunk_grid: { name: 'regular', configuration: { chunk_shape: chunks } },
    chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
    codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
    fill_value: 'NaN',
    attributes,
  };
}

/**
 * Two stored XY resolutions cover the same extent: 64-by-64 cells and a
 * 16-by-16 overview with four times the cell spacing. Eight-cell chunks make
 * pan and cache assertions distinguish separate source requests. Both levels
 * keep two heights and two frames so only horizontal resolution can change.
 */
function fixture(groupLevels = false, geographic = false) {
  const group = { zarr_format: 3, node_type: 'group', attributes: {} };
  const spatial = (size, scale) => ({
    'proj:code': geographic ? 'EPSG:4326' : 'EPSG:3857',
    'spatial:dimensions': ['y', 'x'],
    'spatial:registration': 'pixel',
    'spatial:shape': [size, size],
    'spatial:transform': [scale, 0, geographic ? -32 : 0, 0, -scale, 64],
  });
  const nodes = {
    height: metadata([2], [2], ['z'], { units: 'm', positive: 'up', axis: 'Z' }, 'float64'),
  };

  if (groupLevels) {
    nodes.field = {
      ...group,
      attributes: {
        ...spatial(64, 1),
        multiscales: { layout: [{ asset: '.' }, { asset: 'overview' }] },
      },
    };
    nodes['field/overview'] = { ...group, attributes: spatial(16, 4) };
    nodes['field/values'] = metadata([2, 2, 64, 64], [1, 2, 8, 8], ['time', 'z', 'y', 'x']);
    nodes['field/overview/values'] = metadata(
      [2, 2, 16, 16],
      [1, 2, 8, 8],
      ['time', 'z', 'y', 'x'],
    );
  } else {
    nodes.field = {
      ...group,
      attributes: {
        'proj:code': geographic ? 'EPSG:4326' : 'EPSG:3857',
        'spatial:dimensions': ['y', 'x'],
        multiscales: {
          layout: [
            {
              asset: 'fine',
              'spatial:shape': [64, 64],
              'spatial:transform': [1, 0, geographic ? -32 : 0, 0, -1, 64],
            },
            {
              asset: 'coarse',
              'spatial:shape': [16, 16],
              'spatial:transform': [4, 0, geographic ? -32 : 0, 0, -4, 64],
            },
          ],
        },
      },
    };
    nodes['field/fine'] = metadata([2, 2, 64, 64], [1, 2, 8, 8], ['time', 'z', 'y', 'x']);
    nodes['field/coarse'] = metadata([2, 2, 16, 16], [1, 2, 8, 8], ['time', 'z', 'y', 'x']);
  }

  const files = new Map(
    Object.entries(nodes).map(([path, node]) => [
      `/${path}/zarr.json`,
      new TextEncoder().encode(JSON.stringify(node)),
    ]),
  );
  files.set(
    '/zarr.json',
    new TextEncoder().encode(
      JSON.stringify({ ...group, consolidated_metadata: { kind: 'inline', metadata: nodes } }),
    ),
  );
  files.set('/height/c/0', new Uint8Array(new Float64Array([5, 15]).buffer));
  const reads = [];
  let pause;
  const store = {
    async get(path, options = {}) {
      options.signal?.throwIfAborted();
      const match =
        /^\/(field\/(?:fine|coarse|values|overview\/values))\/c\/(\d+)\/(\d+)\/(\d+)\/(\d+)$/.exec(
          path,
        );

      if (!match) {
        return files.get(path);
      }

      reads.push(path);
      await pause?.(path, options.signal);
      options.signal?.throwIfAborted();
      const [, , frame, , cy, cx] = match;
      const values = new Float32Array(2 * 8 * 8);

      for (let z = 0; z < 2; z++) {
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 8; x++) {
            values[x + y * 8 + z * 64] =
              Number(frame) * 100 + z * 10 + Number(cy) * 8 + y + Number(cx) * 8 + x;
          }
        }
      }

      return new Uint8Array(values.buffer);
    },
  };

  return {
    store,
    reads,
    pause: (callback) => {
      pause = callback;
    },
    options: {
      field: groupLevels ? 'field/values' : 'field',
      verticalCoordinates: 'height',
      verticalDimension: 'z',
      adaptive: true,
    },
  };
}

/**
 * Synthetic camera centered at normalized grid fractions x and y. Scale one
 * shows the whole grid and larger scales zoom into it. The matrix maps the
 * selected box to camera clip coordinates from -1 to 1 on each axis.
 */
function query(scale = 1, x = 0.5, y = 0.5) {
  return {
    signal: new AbortController().signal,
    viewportSize: [256, 256],
    volumeToClip: [
      2 * scale,
      0,
      0,
      0,
      0,
      2 * scale,
      0,
      0,
      0,
      0,
      2,
      0,
      -2 * scale * x,
      -2 * scale * y,
      -1,
      1,
    ],
  };
}

test('resolution thresholds use actual cell sizes and retain a level near a transition', () => {
  assert.equal(selectResolution([0.1, 0.6, 1.8, 4]), 2);
  assert.equal(selectResolution([0.1, 0.6, 2.5, 4], 2), 2);
  assert.equal(selectResolution([0.1, 0.6, 3.2, 8], 2), 1);
  assert.equal(selectResolution([4, 10]), 0);
});

test('camera bounds handle an enclosing grid and an empty slice', () => {
  const visible = visibleGridBounds(query(4).volumeToClip);

  assert.deepEqual(visible, [0.375, 0.375, 0, 0.625, 0.625, 1]);
  assert.equal(visibleGridBounds(query().volumeToClip, [0, 0, 0, 0, 1, 1]), undefined);
});

for (const groupLevels of [false, true]) {
  test(`adaptive ${groupLevels ? 'group' : 'array'} levels refine and reuse the same cache for both render modes`, async () => {
    const data = fixture(groupLevels);
    const reader = await openZarrGridViewReader(data.store, data.options);

    try {
      assert.equal(data.reads.length, 0);
      assert.equal(reader.levelPath, groupLevels ? '.' : 'coarse');

      const coarse = await reader.readPrepared(0, query(0.1));
      const fine = await reader.readPrepared(0, query(4));

      assert.equal(reader.levelPath, groupLevels ? '.' : 'fine');

      assert.match(coarse.field.array.path, groupLevels ? /overview\/values$/ : /coarse$/);
      assert.match(fine.field.array.path, groupLevels ? /field\/values$/ : /fine$/);
      assert.ok(fine.region.end[0] - fine.region.start[0] < 64);
      assert.ok(fine.dimensions.reduce((a, b) => a * b, 1) < 8192);
      assert.equal(prepareGridVolume(fine).values.length, fine.values.length);
      assert.ok((await prepareGridCells(fine, 2, [0, 100])).some((mesh) => mesh.count > 0));

      const count = data.reads.length;
      const repeated = await reader.readPrepared(0, query(4));

      assert.equal(repeated, fine);
      assert.equal(data.reads.length, count);
      assert.equal(reader.getDebugState().reusedView, true);
      await reader.readPrepared(0, query(0.1));
      assert.equal(data.reads.length, count);
    } finally {
      reader.dispose();
    }
  });
}

test('adaptive inspector footprints describe separate native chunks and retain time selections', async () => {
  const data = fixture();
  const reader = await openZarrGridViewReader(data.store, data.options);

  try {
    await reader.readPrepared(1, query());
    const state = reader.getDebugState();

    assert.ok(state.chunks.length > 1);
    assert.ok(
      new Set(state.chunks.map((chunk) => JSON.stringify([chunk.min, chunk.max]))).size > 1,
    );
    assert.ok(state.chunks.every((chunk) => chunk.max[0] - chunk.min[0] < 1));
    assert.ok(state.chunks.every((chunk) => chunk.id.includes(':1,')));
    assert.ok(state.chunks.every((chunk) => chunk.details.endsWith('/fine')));
    const before = state.chunks.map((chunk) => [chunk.id, chunk.min, chunk.max]);

    await reader.readPrepared(1, query());
    assert.deepEqual(
      reader.getDebugState().chunks.map((chunk) => [chunk.id, chunk.min, chunk.max]),
      before,
    );
  } finally {
    reader.dispose();
  }
});

test('panning reads new native chunks and a return visit reuses cached values', async () => {
  const data = fixture();
  const reader = await openZarrGridViewReader(data.store, data.options);

  try {
    await reader.readPrepared(0, query(8, 0.2, 0.2));
    const firstReads = data.reads.length;

    await reader.readPrepared(0, query(8, 0.8, 0.8));
    assert.ok(data.reads.length > firstReads);
    const afterPan = data.reads.length;

    await reader.readPrepared(0, query(8, 0.2, 0.2));
    assert.equal(data.reads.length, afterPan);
  } finally {
    reader.dispose();
  }
});

test('metadata opening permits a large array while reads still enforce allocation limits', async () => {
  const nodes = new Map([
    [
      '/zarr.json',
      new TextEncoder().encode(
        JSON.stringify(metadata([2, 8192, 8192], [2, 8, 8], ['z', 'y', 'x'])),
      ),
    ],
  ]);
  const store = { get: async (path) => nodes.get(path) };
  const options = {
    layout: { axes: ['z', 'y', 'x'], origin: [0, 0, 0], spacing: [1, 1, 10] },
    maxCells: 128,
  };
  const source = await openZarrGridReader(store, options);

  try {
    await assert.rejects(source.read(0), /maxCells/);
    const region = await source.read(0, { region: { start: [0, 0, 0], end: [2, 2, 2] } });

    assert.deepEqual(region.dimensions, [2, 2, 2]);
  } finally {
    source.dispose();
  }
});

test('cropped geographic volumes retain their height scale and cell diagnostics follow latitude', async () => {
  const data = fixture(false, true);
  const reader = await openZarrGridViewReader(data.store, data.options);

  try {
    const north = await reader.readPrepared(0, query(8, 0.2, 0.8));
    const south = await reader.readPrepared(0, query(8, 0.8, 0.2));
    const first = prepareGridVolume(north, { elevationScale: reader.volumeElevationScale });
    const second = prepareGridVolume(south, { elevationScale: reader.volumeElevationScale });

    assert.equal(first.spacing[2], second.spacing[2]);
    assert.equal(first.origin[2], second.origin[2]);
    assert.equal(first.spacing[2], reader.geometry.spacing[2]);
    await reader.readPrepared(0, { ...query(), elevationMode: 'uniform' });
    const volumeChunks = reader.getDebugState().chunks;

    assert.ok(volumeChunks.every((chunk) => Math.abs(chunk.max[2] - 1) < 1e-8));
    await reader.readPrepared(0, { ...query(), elevationMode: 'latitude' });
    const cellChunks = reader.getDebugState().chunks;

    assert.ok(new Set(cellChunks.map((chunk) => chunk.max[2].toFixed(6))).size > 1);
    assert.ok(cellChunks.some((chunk) => chunk.max[2] > 1.5));
  } finally {
    reader.dispose();
  }
});

test('an explicit level remains pinned while camera reads still select smaller regions', async () => {
  const data = fixture();
  const reader = await openZarrGridViewReader(data.store, { ...data.options, levelPath: 'coarse' });

  try {
    const grid = await reader.readPrepared(0, query(8));

    assert.equal((await reader.gridReader.getLevels()).length, 1);
    assert.match(grid.field.array.path, /coarse$/);
    assert.ok(grid.dimensions[0] < 16);
    assert.ok(data.reads.every((path) => !path.includes('/fine/')));
  } finally {
    reader.dispose();
  }
});

test('a cancelled refinement cannot replace the next time selection or its diagnostics', async () => {
  const data = fixture();
  const reader = await openZarrGridViewReader(data.store, data.options);
  const controller = new AbortController();
  let notify;
  const started = new Promise((resolve) => {
    notify = resolve;
  });

  try {
    await reader.readPrepared(0, query(0.1));
    data.pause((path, signal) => {
      if (path.includes('/fine/c/0/')) {
        notify();
        return new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
      }
    });
    const stale = reader.readPrepared(0, { ...query(4), signal: controller.signal });
    const cancelled = assert.rejects(stale, (error) => error.name === 'AbortError');

    await started;
    controller.abort();
    const current = await reader.readPrepared(1, query(4));

    await cancelled;
    assert.ok(current.values.some((value) => value >= 100));
    assert.equal(reader.getDebugState().frameIndex, 1);
    assert.ok(reader.getDebugState().chunks.every((chunk) => chunk.id.includes(':1,')));
  } finally {
    controller.abort();
    reader.dispose();
  }
});

test('single-resolution data refines sampling inside a configured region and respects its budget', async () => {
  const info = metadata([2, 8192, 8192], [2, 8, 8], ['z', 'y', 'x']);
  const store = {
    get: async (path) =>
      path === '/zarr.json' ? new TextEncoder().encode(JSON.stringify(info)) : undefined,
  };
  const reader = await openZarrGridViewReader(store, {
    adaptive: true,
    layout: { axes: ['z', 'y', 'x'], origin: [0, 0, 0], spacing: [1, 1, 10] },
    region: { start: [1024, 1024, 0], end: [7168, 7168, 2] },
    maxCells: 128,
  });

  try {
    const overview = await reader.readPrepared(0, query(0.01));
    const detail = await reader.readPrepared(0, query(16));

    assert.ok(detail.region.step[0] < overview.region.step[0]);
    assert.ok(detail.values.length <= 128);
    assert.ok(detail.region.start[0] >= 1024);
    assert.ok(detail.region.end[0] <= 7168);
    assert.deepEqual([...detail.vertical.centers], [5, 15]);
  } finally {
    reader.dispose();
  }
});

test('geographic volume samples stay on the same map lattice when the camera region moves', async () => {
  const data = fixture(false, true);
  const source = await openZarrGridReader(data.store, data.options);

  try {
    const first = await source.read(0, {
      levelIndex: 0,
      region: { start: [8, 8, 0], end: [40, 40, 2] },
    });
    const next = await source.read(0, {
      levelIndex: 0,
      region: { start: [12, 12, 0], end: [44, 44, 2] },
    });
    const options = { alignToMapGrid: true, elevationScale: 1 };
    const a = prepareGridVolume(first, options);
    const b = prepareGridVolume(next, options);

    assert.equal(a.spacing[0], b.spacing[0]);
    assert.equal(a.spacing[1], b.spacing[1]);
    const offsetX = (a.origin[0] - b.origin[0]) / a.spacing[0];
    const offsetY = (a.origin[1] - b.origin[1]) / a.spacing[1];

    assert.ok(Math.abs(offsetX - Math.round(offsetX)) < 1e-8);
    assert.ok(Math.abs(offsetY - Math.round(offsetY)) < 1e-8);
    let compared = 0;

    for (let y = 2; y < a.dimensions[1] - 2; y++) {
      for (let x = 2; x < a.dimensions[0] - 2; x++) {
        const bx = x + Math.round(offsetX);
        const by = y + Math.round(offsetY);

        if (bx < 2 || by < 2 || bx >= b.dimensions[0] - 2 || by >= b.dimensions[1] - 2) {
          continue;
        }

        assert.ok(
          Math.abs(a.values[x + y * a.dimensions[0]] - b.values[bx + by * b.dimensions[0]]) < 1e-5,
        );
        compared++;
      }
    }

    assert.ok(compared > 100);
    assert.throws(() => prepareGridVolume(first, { ...options, maxCells: 10 }), /exceeds maxCells/);
  } finally {
    source.dispose();
  }
});

test('adaptive cells retain unequal native depth intervals without requiring volume resampling', async () => {
  const data = fixture();
  const { verticalCoordinates: _coordinate, ...options } = data.options;
  const reader = await openZarrGridViewReader(data.store, {
    ...options,
    verticalBounds: [
      [0, -1],
      [-1, -5],
    ],
  });

  try {
    const grid = await reader.readPrepared(0, query(4));

    assert.deepEqual([...grid.vertical.bounds], [0, -1, -1, -5]);
    assert.ok((await prepareGridCells(grid, 2, [0, 100])).some((mesh) => mesh.count > 0));
    assert.throws(() => prepareGridVolume(grid), /regular physical heights/);
  } finally {
    reader.dispose();
  }
});

test('explicit navigation heights skip coordinate chunks while preparation still validates them', async () => {
  const nodes = {
    '/zarr.json': { zarr_format: 3, node_type: 'group', attributes: {} },
    '/values/zarr.json': metadata([2, 2, 2], [1, 2, 2], ['z', 'y', 'x']),
    '/height/zarr.json': metadata([2, 2, 2], [1, 2, 2], ['z', 'y', 'x'], { units: 'm', axis: 'Z' }),
  };
  const files = new Map(
    Object.entries(nodes).map(([path, node]) => [
      path,
      new TextEncoder().encode(JSON.stringify(node)),
    ]),
  );
  let heightReads = 0;
  const store = {
    async get(path) {
      if (path.startsWith('/height/c/')) {
        heightReads++;
        return new Uint8Array(new Float32Array([5, 5, 5, 5]).buffer);
      }

      return files.get(path);
    },
  };
  const reader = await openZarrGridViewReader(store, {
    adaptive: true,
    field: 'values',
    verticalCoordinates: 'height',
    layout: { axes: ['z', 'y', 'x'], origin: [0, 0, 0], spacing: [1, 1, 1] },
    vertical: { origin: 0, spacing: 10, count: 2 },
  });

  try {
    assert.equal(heightReads, 0, 'Opening explicit navigation bounds must not read source heights');
    await assert.rejects(reader.readPrepared(0, query(4)), /strictly monotonic/);
    assert.equal(heightReads, 2, 'Preparation must still read and check stored heights');
  } finally {
    reader.dispose();
  }
});

test('an explicit vertical grid supplies bounds for one selected native height', async () => {
  const data = fixture();
  const reader = await openZarrGridViewReader(data.store, {
    ...data.options,
    levelPath: 'fine',
    region: { start: [0, 0, 0], end: [64, 64, 1] },
    vertical: { origin: 0, spacing: 10, count: 1 },
  });

  try {
    const grid = await reader.readPrepared(0, query(4));

    assert.equal(grid.dimensions[2], 1);
    assert.equal(prepareGridVolume(grid).dimensions[2], 1);
  } finally {
    reader.dispose();
  }
});

test('coarse volume and cells cover the full source edges without moving interior samples', async () => {
  const data = fixture(false, true);
  const reader = await openZarrGridViewReader(data.store, data.options);

  try {
    const grid = await reader.readPrepared(0, query(0.025));
    const volume = prepareGridVolume(grid, {
      alignToMapGrid: true,
      elevationScale: reader.volumeElevationScale,
      sourceBounds: reader.sourceBounds,
    });
    const meshes = await prepareGridCells(grid, 8, [0, 100], undefined, reader.sourceBounds);
    const full = reader.geometry;
    const cellBounds = meshes.map((mesh) => getCellMeshBounds(mesh, 1));

    assert.ok(grid.region.step[0] > 1);

    for (const axis of [0, 1]) {
      const start = full.origin[axis];
      const end = start + full.spacing[axis] * full.dimensions[axis];

      assert.ok(volume.origin[axis] <= Math.min(start, end) + 1e-8);
      assert.ok(
        volume.origin[axis] + volume.spacing[axis] * volume.dimensions[axis] >=
          Math.max(start, end) - 1e-8,
      );
      assert.ok(
        Math.abs(Math.min(...cellBounds.map((bounds) => bounds[axis])) - Math.min(start, end)) <
          1e-6,
      );
      assert.ok(
        Math.abs(Math.max(...cellBounds.map((bounds) => bounds[axis + 3])) - Math.max(start, end)) <
          1e-6,
      );
    }

    assert.ok(volume.values.some(Number.isFinite));
  } finally {
    reader.dispose();
  }
});

test('direct reads and coordinate descriptions use the selected resolution extent', async () => {
  const data = fixture();
  const source = await openZarrGridReader(data.store, data.options);

  try {
    assert.match(source.field.array.path, /coarse$/);

    for (const [levelIndex, size] of [
      [0, 64],
      [1, 16],
    ]) {
      const grid = await source.read(0, { levelIndex });
      const description = await source.describe(0, undefined, { levelIndex });

      assert.deepEqual(grid.dimensions, [size, size, 2]);
      assert.deepEqual(description.dimensions, [size, size, 2]);
      assert.deepEqual(grid.region, { start: [0, 0, 0], end: [size, size, 2], step: [1, 1, 1] });
    }

    const region = { start: [4, 4, 0], end: [8, 8, 2] };
    const cropped = await source.read(0, { levelIndex: 0, region });

    assert.deepEqual(cropped.dimensions, [4, 4, 2]);
    assert.deepEqual(cropped.region, { ...region, step: [1, 1, 1] });
  } finally {
    source.dispose();
  }
});

test('coarse global cells stay inside geographic bounds during small pans and zooms', async () => {
  for (const width of [1, 2, 4]) {
    const height = 1;
    const info = metadata([2, height, width], [2, height, width], ['z', 'y', 'x']);
    const store = {
      get: async (path) =>
        path === '/zarr.json' ? new TextEncoder().encode(JSON.stringify(info)) : undefined,
    };
    const reader = await openZarrGridViewReader(store, {
      adaptive: true,
      layout: {
        axes: ['z', 'y', 'x'],
        origin: [-180, 85, 0],
        spacing: [360 / width, -170, 10],
        crs: 'EPSG:4326',
      },
    });

    try {
      for (const view of [query(), query(1.01, 0.501, 0.499), query(0.99, 0.499, 0.501)]) {
        const grid = await reader.readPrepared(0, view);

        assert.equal(grid.dimensions[2], 2);
        assert.ok(grid.values.every(Number.isNaN));
        assert.ok(grid.region.end[0] <= width);
        assert.ok(grid.region.end[1] <= height);
      }
    } finally {
      reader.dispose();
    }
  }
});

test('native cell regions stay fixed through small pans and are ordered from the camera center', async () => {
  const { selectCellRegions } = await import('../dist/viewport-loading/select-cell-regions.js');
  const options = {
    levels: [{ dimensions: [512, 512, 8], edges: { x: 0, y: 512, dx: 1, dy: -1 } }],
    geometry: { dimensions: [512, 512, 8], origin: [0, 512, 0], spacing: [1, -1, 1] },
    volumeToClip: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, -1, -1, -1, 1],
    viewportSize: [1024, 1024],
    domain: { start: [0, 0, 0], end: [512, 512, 8] },
    maxCells: 2_000_000,
    maxBytes: 128 * 1024 * 1024,
  };
  const regions = selectCellRegions(options);
  assert.ok(regions.length > 1);
  assert.equal(
    regions.reduce(
      (area, { nativeRegion }) =>
        area +
        (nativeRegion.end[0] - nativeRegion.start[0]) *
          (nativeRegion.end[1] - nativeRegion.start[1]),
      0,
    ),
    512 * 512,
  );
  const distances = regions.map(({ nativeRegion }) =>
    Math.hypot(
      (nativeRegion.start[0] + nativeRegion.end[0]) / 2 - 256,
      (nativeRegion.start[1] + nativeRegion.end[1]) / 2 - 256,
    ),
  );
  assert.ok(
    distances.every((distance, index) => index === 0 || distances[index - 1] <= distance),
    'Regions nearest the camera center must be first regardless of the region size',
  );
  const moved = [...options.volumeToClip];
  moved[12] += 0.01;
  const next = selectCellRegions({
    ...options,
    volumeToClip: moved,
    previous: new Map(regions.map((region) => [region.id, region])),
  });
  for (const region of next) {
    const previous = regions.find((other) => other.id === region.id);
    assert.ok(previous);
    assert.deepEqual(region.nativeRegion, previous.nativeRegion);
    assert.deepEqual(
      region.region,
      previous.region,
      'Small pans must reuse the full prepared footprint',
    );
  }
  const deep = selectCellRegions({
    ...options,
    levels: options.levels.map((level) => ({ ...level, dimensions: [512, 512, 411] })),
    domain: { start: [0, 0, 0], end: [512, 512, 411] },
    geometry: { ...options.geometry, dimensions: [512, 512, 411] },
  });
  assert.ok(
    deep.every(
      ({ region }) =>
        region.end.reduce(
          (count, end, axis) =>
            count * Math.ceil((end - region.start[axis]) / (region.step?.[axis] ?? 1)),
          1,
        ) <= options.maxCells,
    ),
    'Budget the whole stable footprint rather than just its visible corner',
  );
  const defaultWidth = Math.max(
    ...regions.map(({ nativeRegion }) => nativeRegion.end[0] - nativeRegion.start[0]),
  );
  const capped = selectCellRegions({ ...options, maxBytes: 16 * 1024, maxCells: 1024 });
  assert.ok(
    capped.every(
      (region) => region.nativeRegion.end[0] - region.nativeRegion.start[0] < defaultWidth,
    ),
  );
  assert.ok(
    capped.every((region) =>
      region.region.end.every((end, axis) => end > region.region.start[axis]),
    ),
  );
});
