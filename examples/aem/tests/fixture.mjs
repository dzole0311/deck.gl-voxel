// Overlapping GeoZarr fields near the example's starting camera.
// All payloads are uncompressed so browser tests exercise loading without network access.
export function createAemFixture({ size = 32, spatialChunkSize = size } = {}) {
  const cellMeters = 8000 / size;
  const nodes = { coarse_fraction: { zarr_format: 3, node_type: 'group', attributes: {} } };
  const chunks = new Map();
  const depth = 32;
  const originX = -13312250;
  const originY = 4373640;

  function array(path, shape, data, attributes = {}) {
    const chunkShape = shape.map((length, axis) =>
      axis >= shape.length - 2 && shape.length > 1 ? Math.min(length, spatialChunkSize) : length,
    );
    nodes[path] = {
      zarr_format: 3,
      node_type: 'array',
      shape,
      data_type: data instanceof Uint8Array ? 'uint8' : 'float32',
      dimension_names:
        shape.length === 3 ? ['z', 'y', 'x'] : shape.length === 2 ? ['y', 'x'] : ['z'],
      chunk_grid: { name: 'regular', configuration: { chunk_shape: chunkShape } },
      chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
      fill_value: data instanceof Uint8Array ? 0 : 'NaN',
      codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
      attributes,
    };
    const counts = shape.map((size, axis) => Math.ceil(size / chunkShape[axis]));
    const positions = shape.map(() => 0);
    const write = (axis) => {
      if (axis < shape.length) {
        for (let index = 0; index < counts[axis]; index++) {
          positions[axis] = index;
          write(axis + 1);
        }
        return;
      }
      const chunk = new data.constructor(chunkShape.reduce((size, count) => size * count, 1));
      for (let flat = 0; flat < chunk.length; flat++) {
        let remaining = flat;
        const cell = positions.map((position, axis) => position * chunkShape[axis]);
        for (let axis = shape.length - 1; axis >= 0; axis--) {
          cell[axis] += remaining % chunkShape[axis];
          remaining = Math.floor(remaining / chunkShape[axis]);
        }
        if (cell.every((index, axis) => index < shape[axis])) {
          const source = cell.reduce((offset, index, axis) => offset * shape[axis] + index, 0);
          chunk[flat] = data[source];
        }
      }
      chunks.set(`/${path}/c/${positions.join('/')}`, Buffer.from(chunk.buffer));
    };
    write(0);
  }

  for (const [index, id] of ['survey-area-1', 'survey-area-2', 'survey-area-1-distant'].entries()) {
    const path = `coarse_fraction/${id}`;
    const x = originX + index * cellMeters * 8;
    // A remote field verifies that empty camera selections do not fetch its data
    // or expand the inspector to include its full source extent.
    const y = originY + (index === 2 ? 1_000_000 : 0);
    const layout = [0, 1, 2].map((level) => ({
      asset: String(level),
      'spatial:shape': [size / 2 ** level, size / 2 ** level],
      'spatial:transform': [cellMeters * 2 ** level, 0, x, 0, -cellMeters * 2 ** level, y],
      ...(level > 0 ? { derived_from: '0', resampling_method: 'average' } : {}),
    }));
    nodes[path] = {
      zarr_format: 3,
      node_type: 'group',
      attributes: {
        'proj:code': 'EPSG:3857',
        'spatial:dimensions': ['y', 'x'],
        'spatial:registration': 'pixel',
        'spatial:shape': [size, size],
        'spatial:transform': layout[0]['spatial:transform'],
        multiscales: { layout },
        survey_area_id: id === 'survey-area-1-distant' ? 'survey-area-1' : id,
        title: `Synthetic ${id}`,
      },
    };
    for (const level of [0, 1, 2]) {
      const width = size / 2 ** level;
      array(
        `${path}/${level}`,
        [depth, width, width],
        new Float32Array(depth * width * width).fill(index === 0 ? 0.2 + level * 0.1 : 0.7),
      );
    }
    const validity = new Uint8Array(depth * size * size).fill(1);
    for (let z = 0; z < depth; z++) {
      for (let y = 0; y < size; y++) {
        for (let x = 14; x < 18; x++) {
          validity[x + size * (y + size * z)] = 0;
        }
      }
    }
    array(`${path}/validity`, [depth, size, size], validity);
    array(`${path}/ground_elevation`, [size, size], new Float32Array(size * size).fill(50), {
      actual_range: [50, 50],
      units: 'm',
      positive: 'up',
    });
    array(
      `${path}/z`,
      [depth],
      Float32Array.from({ length: depth }, (_, z) => -107.5 + z * 5),
      { units: 'm', positive: 'up' },
    );
  }

  /** Provides one consolidated metadata document and the corresponding source chunks. */
  return function response(path) {
    if (path === '/zarr.json') {
      return {
        json: {
          zarr_format: 3,
          node_type: 'group',
          attributes: {},
          consolidated_metadata: { kind: 'inline', must_understand: false, metadata: nodes },
        },
      };
    }
    if (path.endsWith('/zarr.json')) {
      const metadata = nodes[path.slice(1, -'/zarr.json'.length)];
      return metadata ? { json: metadata } : { status: 404 };
    }
    const body = chunks.get(path);
    return body ? { body, contentType: 'application/octet-stream' } : { status: 404 };
  };
}

export const aemResponse = createAemFixture();
