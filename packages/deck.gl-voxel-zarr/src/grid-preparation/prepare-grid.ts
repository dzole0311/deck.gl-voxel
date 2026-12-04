import { apply } from '@developmentseed/affine';
import type { Vector3 } from 'deck.gl-voxel';
import type { FieldMetadata } from '../arrays/array-interpretation.js';
import { getGridLimits, readGridGeometry } from './grid-geometry.js';
import {
  type GridReadRegion,
  GridSampleStatus,
  type PreparedGrid,
  type PrepareGridOptions,
} from './grid-types.js';
import { readGridArray, readNativeCoverage } from './read-array.js';
import {
  createRegularVerticalCoordinates,
  resampleVerticalSamples,
} from './vertical-coordinates.js';

/**
 * Spaces intermediate progress snapshots 50 ms apart to avoid copying the full
 * output grid after every small chunk. This allows about 20 updates per second.
 * The first snapshot and the final chunk do not wait for this interval.
 */
const PROGRESS_INTERVAL_MS = 50;

// Yield during native coverage work after about 8 ms so large sparse masks
// leave time for camera input. This is a scheduling target rather than a deadline.
const COVERAGE_YIELD_INTERVAL_MS = 8;

// Check time every 64 KiB of packed flags so long empty regions also yield
// without reading the clock for every byte.
const COVERAGE_SCAN_CHECK_BYTES = 64 * 1024;

const SPATIAL_ROLES = ['x', 'y', 'z'] as const;

/**
 * Stop one preparation at 65536 chunk jobs. A source with very small chunks
 * could otherwise create a large job list before reading any values. This limit
 * is chosen by this package and is not required by Zarr or based on a speed benchmark.
 */
const MAX_CHUNK_JOBS = 65536;

/**
 * Run up to eight preparation jobs at once so they cannot all allocate temporary
 * read arrays together. The source cache has a separate limit for chunk loads.
 * Eight is our starting choice and has not been shown to be best for every store.
 */
const PREPARATION_CONCURRENCY = 8;

/**
 * Prepares a selected region for either render mode without creating meshes or display coordinates.
 * Returned values use float32. Missing values and values
 * outside the finite float32 range become NaN.
 * XY coordinates stay in the source CRS. Vertical coordinates
 * use meters with positive values pointing up.
 * Stored heights and cell bounds are kept unless regular vertical sampling is requested.
 * Stored interval bounds require a one-dimensional coordinate array.
 * The caller keeps ownership of the source cache. Preparation never disposes it.
 * Each request is limited to 65536 chunk jobs to bound planning work.
 * Progress snapshots own their value and status arrays and share read-only coordinate arrays.
 * @throws If placement or selection or coordinates are unsupported or allocation limits are exceeded.
 * @throws If a read fails or is cancelled. Snapshots already published stay unchanged.
 */
export async function prepareFieldGrid(
  field: FieldMetadata,
  options: PrepareGridOptions,
): Promise<PreparedGrid> {
  const work = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, work.signal]) : work.signal;

  try {
    const {
      context: geometryContext,
      dimensions,
      sourceDimensions,
      horizontal,
      vertical,
    } = await readGridGeometry(field, { ...options, signal });
    const context = {
      ...geometryContext,
      ...(options.priorityForPosition && {
        priorityForChunk: (column: number, row: number) => {
          const point = apply(
            horizontal.affine,
            (column - options.region.start[0]) / geometryContext.step[0],
            (row - options.region.start[1]) / geometryContext.step[1],
          );

          return options.priorityForPosition?.(point[0], point[1]) ?? 0;
        },
      }),
    };
    const request = context.options;
    const { start, end } = request.region;
    const { step, selection } = context;
    const target = request.vertical;
    const array = field.array;
    const axes = field.dimensions.map((dimension) => dimension.role);
    const sourceCount = sourceDimensions.reduce((count, size) => count * size, 1);

    if (!array.is('number')) {
      throw new Error('Grid preparation requires numeric scalar data.');
    }

    const values = new Float32Array(sourceCount).fill(Number.NaN);
    const readiness = new Uint8Array(sourceCount);
    const planeSize = sourceDimensions[0] * sourceDimensions[1];

    for (let index = 0; index < sourceCount; index++) {
      const coordinate =
        vertical.centers[vertical.layout === 'axis' ? Math.floor(index / planeSize) : index];

      if (!Number.isFinite(coordinate)) {
        readiness[index] = GridSampleStatus.Missing;
      }
    }

    const gridGeometry = { horizontal, vertical, dimensions: sourceDimensions };
    const coverage = request.coverage
      ? await readNativeCoverage(request.coverage, gridGeometry, context, request.nativeRegion)
      : undefined;
    const exclusions = await Promise.all(
      (request.excludedCoverage ?? []).map((owner) =>
        readNativeCoverage(owner, coverage?.nativeGrid ?? gridGeometry, context),
      ),
    );
    const sampledExclusions = exclusions.map(
      (owner) => owner.sampleForGrid?.(gridGeometry) ?? owner,
    );
    const ground = request.coverage?.ground
      ? Float32Array.from(
          { length: planeSize },
          (_, index) =>
            coverage?.ground(
              index % sourceDimensions[0],
              Math.floor(index / sourceDimensions[0]),
            ) ?? Number.NaN,
        )
      : undefined;
    let lastCoverageYield = performance.now();
    let nativeCoverage: Omit<NonNullable<PreparedGrid['nativeCoverage']>, 'values'> | undefined;

    if (coverage?.nativeGrid && request.coverage?.validity && !target) {
      const native = coverage.nativeGrid;
      const [width, height, depth] = native.dimensions;
      const count = width * height * depth;
      const bytes = Math.ceil(count / 8) + width * height * Float32Array.BYTES_PER_ELEMENT;

      if (!Number.isSafeInteger(count) || bytes > getGridLimits(request).maxBytes) {
        throw new Error('Native coverage exceeds the preparation byte budget.');
      }

      const owners = exclusions
        .filter((owner) => owner.nativeGrid)
        .map((owner) => owner.sampleForGrid?.(native) ?? owner);
      const original = coverage.nativeValidity;

      if (!original) {
        throw new Error('Native coverage requires a validity mask.');
      }

      // Share unchanged coverage across progress snapshots. Only overlap masking
      // needs a private copy so another field can never change this source mask.
      const copyBytes = owners.length ? original.byteLength : 0;
      context.reserveBytes(
        copyBytes +
          width * height * Float32Array.BYTES_PER_ELEMENT +
          sourceCount * Float32Array.BYTES_PER_ELEMENT * (request.onProgress ? 2 : 1),
      );
      const mask = owners.length ? original.slice() : original;
      const ground = new Float32Array(width * height);

      for (let y = 0; y < height; y++) {
        signal.throwIfAborted();

        for (let x = 0; x < width; x++) {
          ground[x + width * y] = coverage.nativeGround?.(x, y) ?? 0;
        }

        if (performance.now() - lastCoverageYield >= COVERAGE_YIELD_INTERVAL_MS) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          lastCoverageYield = performance.now();
        }
      }

      if (owners.length) {
        // Most native positions can be empty. Inspect set bits only instead of
        // checking every height in every unmeasured column against every owner.
        for (let byte = 0; byte < mask.length; byte++) {
          if (
            byte % COVERAGE_SCAN_CHECK_BYTES === 0 &&
            performance.now() - lastCoverageYield >= COVERAGE_YIELD_INTERVAL_MS
          ) {
            signal.throwIfAborted();
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            lastCoverageYield = performance.now();
          }

          const measured = mask[byte] ?? 0;

          if (!measured) {
            continue;
          }

          for (let bit = 0; bit < 8; bit++) {
            if (!(measured & (1 << bit))) {
              continue;
            }

            const index = byte * 8 + bit;
            const x = index % width;
            const y = Math.floor(index / width) % height;
            const z = Math.floor(index / (width * height));

            if (owners.some((owner) => owner.valid(x, y, z))) {
              mask[byte] = (mask[byte] ?? 0) & ~(1 << bit);
            }
          }
        }
      }

      nativeCoverage = { ...native, validity: mask, ground };
    }

    const outputVertical = target ? createRegularVerticalCoordinates(target) : vertical;
    let lastPublish = Number.NEGATIVE_INFINITY;
    const result = (snapshot: boolean): PreparedGrid => {
      const sampled = target
        ? resampleVerticalSamples(
            { values, readiness, vertical },
            planeSize,
            sourceDimensions[2],
            target,
            outputVertical,
          )
        : { values, readiness, vertical };

      return {
        field,
        region: request.region,
        selection,
        dimensions,
        changedRegion: { start: [0, 0, 0], end: [...dimensions] },
        horizontal,
        ...(ground && { ground }),
        ...(nativeCoverage && {
          nativeCoverage: { ...nativeCoverage, values: snapshot ? values.slice() : values },
        }),
        values: nativeCoverage
          ? Float32Array.from(sampled.values, (value, index) =>
              sampled.readiness[index] === GridSampleStatus.Valid ? value : Number.NaN,
            )
          : snapshot && !target
            ? sampled.values.slice()
            : sampled.values,
        readiness: snapshot && !target ? sampled.readiness.slice() : sampled.readiness,
        vertical: sampled.vertical,
        verticalSampling: !target ? 'native' : vertical.bounds ? 'interval' : 'linear',
      };
    };

    // Plan by native chunks even when output sampling skips source cells.
    // Zarrita must decode each touched compressed chunk in full so a larger
    // output step does not promise a proportional reduction in downloaded bytes.
    const spatialChunks = SPATIAL_ROLES.map((role) => array.chunks[axes.indexOf(role)] ?? 1);
    const ranges = spatialChunks.map((chunkSize, axis) => {
      const first = start[axis] ?? 0;
      const stride = step[axis] ?? 1;
      const count = sourceDimensions[axis] ?? 0;
      const result: Array<readonly [number, number]> = [];

      for (let sample = 0; sample < count;) {
        const nextChunk = (Math.floor((first + sample * stride) / chunkSize) + 1) * chunkSize;
        const next = Math.min(count, Math.ceil((nextChunk - first) / stride));

        result.push([sample, next]);
        sample = next;
      }

      return result;
    });
    const jobCount = ranges.reduce((count, axis) => count * axis.length, 1);

    if (!Number.isSafeInteger(jobCount) || jobCount > MAX_CHUNK_JOBS) {
      throw new Error(
        `Source preparation exceeds ${MAX_CHUNK_JOBS} chunk jobs. Select a smaller region or a larger step.`,
      );
    }

    const regionsByChunk = new Map<string, GridReadRegion[]>();
    let regionCount = 0;

    for (const region of request.readRegions ?? []) {
      const matches = ranges.map((axisRanges, axis) =>
        axisRanges.flatMap(([first, last], index) => {
          const sourceStart = (start[axis] ?? 0) + first * (step[axis] ?? 1);
          const sourceEnd = Math.min(end[axis] ?? 0, (start[axis] ?? 0) + last * (step[axis] ?? 1));

          return sourceStart < (region.end[axis] ?? 0) && sourceEnd > (region.start[axis] ?? 0)
            ? [index]
            : [];
        }),
      );

      for (const z of matches[2] ?? []) {
        for (const y of matches[1] ?? []) {
          for (const x of matches[0] ?? []) {
            const key = `${x},${y},${z}`;
            const regions = regionsByChunk.get(key) ?? [];

            regions.push(region);
            regionsByChunk.set(key, regions);
            regionCount++;

            if (regionCount > MAX_CHUNK_JOBS) {
              throw new Error(
                'Too many overlapping read regions. Combine their source bounds before preparation.',
              );
            }
          }
        }
      }
    }

    const jobs: Array<GridReadRegion & { regions?: readonly GridReadRegion[] }> = [];

    for (const [zi, [z0, z1]] of (ranges[2] ?? []).entries()) {
      for (const [yi, [y0, y1]] of (ranges[1] ?? []).entries()) {
        for (const [xi, [x0, x1]] of (ranges[0] ?? []).entries()) {
          const first: readonly [number, number, number] = [x0, y0, z0];
          const last: readonly [number, number, number] = [x1, y1, z1];
          const selected = request.readRegions
            ? (regionsByChunk.get(`${xi},${yi},${zi}`) ?? [])
            : undefined;

          if (selected && selected.length === 0) {
            continue;
          }

          jobs.push({
            start: [...first],
            end: [...last],
            priority: selected
              ? selected.reduce(
                  (priority, region) => Math.min(priority, region.priority ?? 0),
                  Number.POSITIVE_INFINITY,
                )
              : 0,
            ...(selected && { regions: selected }),
          });
        }
      }
    }

    let completed = 0;
    const load = async (
      job: GridReadRegion & { regions?: readonly GridReadRegion[] },
    ): Promise<void> => {
      const localStart: Vector3 = [
        start[0] + job.start[0] * step[0],
        start[1] + job.start[1] * step[1],
        start[2] + job.start[2] * step[2],
      ];
      const localEnd: Vector3 = [
        Math.min(end[0], start[0] + job.end[0] * step[0]),
        Math.min(end[1], start[1] + job.end[1] * step[1]),
        Math.min(end[2], start[2] + job.end[2] * step[2]),
      ];
      const sample = await readGridArray(
        array,
        axes.map((_, index) => index),
        {
          ...context,
          options: {
            ...request,
            region: { start: localStart, end: localEnd, step },
            priority: (request.priority ?? 0) + (job.priority ?? 0),
          },
        },
        field.values,
      );

      signal.throwIfAborted();

      for (let z = job.start[2]; z < job.end[2]; z++) {
        for (let y = job.start[1]; y < job.end[1]; y++) {
          for (let x = job.start[0]; x < job.end[0]; x++) {
            const sourceIndex = [
              start[0] + x * step[0],
              start[1] + y * step[1],
              start[2] + z * step[2],
            ];

            if (
              job.regions &&
              !job.regions.some((region) =>
                sourceIndex.every(
                  (index, axis) =>
                    index >= (region.start[axis] ?? 0) && index < (region.end[axis] ?? 0),
                ),
              )
            ) {
              continue;
            }

            const index = x + y * sourceDimensions[0] + z * planeSize;
            const physicalHeight = vertical.centers[vertical.layout === 'axis' ? z : index];
            const value = Math.fround(sample(x - job.start[0], y - job.start[1], z - job.start[2]));
            const valid =
              Number.isFinite(value) &&
              Number.isFinite(physicalHeight) &&
              (!coverage || coverage.valid(x, y, z)) &&
              !sampledExclusions.some((owner) => owner.valid(x, y, z)) &&
              (!ground || Number.isFinite(ground[x + sourceDimensions[0] * y]));

            values[index] = (
              nativeCoverage ? Number.isFinite(value) && Number.isFinite(physicalHeight) : valid
            )
              ? value
              : Number.NaN;
            readiness[index] = valid ? GridSampleStatus.Valid : GridSampleStatus.Missing;
          }
        }
      }

      completed++;

      if (
        request.onProgress &&
        (completed === jobs.length || performance.now() - lastPublish >= PROGRESS_INTERVAL_MS)
      ) {
        request.onProgress(result(true));
        lastPublish = performance.now();
      }
    };

    jobs.sort((left, right) => (left.priority ?? 0) - (right.priority ?? 0));

    const pending = jobs.values();
    const run = async (): Promise<void> => {
      for (const job of pending) {
        signal.throwIfAborted();
        await load(job);
      }
    };

    // Limit temporary read buffers as well as the chunk requests managed by the cache.
    await Promise.all(Array.from({ length: Math.min(PREPARATION_CONCURRENCY, jobs.length) }, run));

    signal.throwIfAborted();

    return result(false);
  } finally {
    work.abort();
  }
}
