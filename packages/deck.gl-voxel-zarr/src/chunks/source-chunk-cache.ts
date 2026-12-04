import {
  type BigintDataType,
  type Chunk,
  defineArrayExtension,
  type NumberDataType,
  type Readable,
  type Array as ZarrArray,
} from 'zarrita';
import { ChunkCache } from './chunk-cache.js';

type NumericDataType = NumberDataType | BigintDataType;

/** Numeric chunks read through Zarrita or a custom source with getChunk. */
export type ChunkSource = Pick<ZarrArray<NumericDataType>, 'chunks' | 'getChunk'> &
  Partial<Pick<ZarrArray<NumericDataType>, 'store' | 'path' | 'shape'>>;

/** Limits cached chunk bytes and the number of chunk reads running at once. */
export interface SourceChunkCacheOptions {
  /** Byte budget for cached chunks. Other source allocations are outside this budget. */
  readonly maxBytes: number;
  /**
   * Maximum concurrent loads across all arrays using this cache.
   * @default 6
   */
  readonly maxRequests?: number;
}

/**
 * Shares decoded chunks across arrays and overlapping reads.
 * Zarr chunk keys include store identity and array path and stored chunk coordinates.
 * Custom sources without store metadata are identified by object identity.
 * Keep one cache per opened source and dispose it when that source is released.
 * Open a new source when mutable data changes. Treat cached chunks as read-only.
 * Views into larger buffers are copied so each entry retains only its own bytes.
 * Array metadata and pending reads and prepared grids use separate memory.
 */
export class SourceChunkCache {
  private readonly lifetime = new AbortController();
  private readonly arrayIdsByStore = new WeakMap<Readable, Map<string, number>>();
  private readonly arrayIds = new WeakMap<ChunkSource, number>();
  private readonly arraysById = new Map<number, ChunkSource>();
  private nextArrayId = 0;
  private readonly cache: ChunkCache<string, Chunk<NumericDataType>>;
  /** Retained decoded-byte budget. Pending reads and prepared grids are separate. */
  readonly maxBytes: number;

  constructor(options: SourceChunkCacheOptions) {
    this.maxBytes = options.maxBytes;
    this.cache = new ChunkCache({
      ...options,
      load: async (key, signal) => {
        const separator = key.indexOf(':');
        const array = this.arraysById.get(Number(key.slice(0, separator)));

        if (!array) {
          throw new Error('The source chunk cache has been disposed.');
        }

        const coordinates = key
          .slice(separator + 1)
          .split(',')
          .filter(Boolean)
          .map(Number);
        const chunk = await array.getChunk(coordinates, { signal });

        signal.throwIfAborted();

        // Some codecs return a view into a larger allocation. Retain only this chunk's bytes.
        return chunk.data.byteLength === chunk.data.buffer.byteLength
          ? chunk
          : { ...chunk, data: chunk.data.slice() };
      },
      byteLength: (chunk) => chunk.data.byteLength,
    });
  }

  /** Bytes used by cached chunks. Reading this does not change eviction order. */
  get byteLength(): number {
    return this.cache.byteLength;
  }

  /** Checks whether a stored chunk is cached without starting a read or changing eviction order. */
  has(array: ChunkSource, coordinates: readonly number[]): boolean {
    return this.cache.has(this.getChunkKey(array, coordinates));
  }

  /** Checks a stored chunk without starting a read or changing its priority. */
  getStatus(array: ChunkSource, coordinates: readonly number[]) {
    return this.cache.getStatus(this.getChunkKey(array, coordinates));
  }

  /**
   * Reads a chunk by its coordinates in stored dimension order.
   * Lower priority numbers start first. A new request can move a shared queued read forward.
   * Cancelling one caller keeps the read running if another caller still needs it.
   * @throws If coordinates are invalid or the cache is disposed or reading fails.
   */
  async read(
    array: ChunkSource,
    coordinates: readonly number[],
    signal?: AbortSignal,
    priority = 0,
  ): Promise<Chunk<NumericDataType>> {
    this.lifetime.signal.throwIfAborted();
    signal?.throwIfAborted();

    if (
      coordinates.length !== array.chunks.length ||
      coordinates.some(
        (coordinate, index) =>
          !Number.isSafeInteger(coordinate) ||
          coordinate < 0 ||
          (array.shape !== undefined &&
            coordinate >= Math.ceil((array.shape[index] ?? 0) / (array.chunks[index] ?? 1))),
      )
    ) {
      throw new Error('Chunk coordinates must match the array rank and lie inside its chunk grid.');
    }

    return this.cache.read(
      this.getChunkKey(array, coordinates),
      signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal,
      priority,
    );
  }

  /**
   * Routes Zarrita get and getChunk calls through the cache without changing array types.
   * Wrap each read separately when its priority differs. The wrappers share cached chunks.
   * A priority function receives stored chunk coordinates. Lower scores start first.
   */
  readonly wrapArray = defineArrayExtension(
    (
      array,
      options: { readonly priority?: number | ((coordinates: readonly number[]) => number) } = {},
    ) => {
      if (!(array.is('number') || array.is('bigint'))) {
        throw new Error(`Expected numeric chunk data at ${array.path}.`);
      }

      this.getArrayId(array);

      return {
        getChunk: (coordinates: number[], request?: { signal?: AbortSignal }) =>
          this.read(
            array,
            coordinates,
            request?.signal,
            typeof options.priority === 'function'
              ? options.priority(coordinates)
              : options.priority,
          ),
      };
    },
  );

  /** Cancels pending reads and removes cached chunks. Open array metadata stays usable. */
  clear(): void {
    this.cache.clear();
  }

  /** Cancels all reads and releases cached chunks and array references. */
  dispose(): void {
    this.lifetime.abort(new Error('The source chunk cache has been disposed.'));
    this.cache.clear();
    this.arraysById.clear();
  }

  private getChunkKey(array: ChunkSource, coordinates: readonly number[]): string {
    return `${this.getArrayId(array)}:${coordinates.join(',')}`;
  }

  private getArrayId(array: ChunkSource): number {
    this.lifetime.signal.throwIfAborted();

    let id = this.arrayIds.get(array);

    if (id !== undefined) {
      return id;
    }

    let paths: Map<string, number> | undefined;

    if (array.store !== undefined && array.path !== undefined) {
      paths = this.arrayIdsByStore.get(array.store);

      if (!paths) {
        paths = new Map();
        this.arrayIdsByStore.set(array.store, paths);
      }

      id = paths.get(array.path);
    }

    if (id === undefined) {
      id = this.nextArrayId++;
      this.arraysById.set(id, array);

      if (array.path !== undefined) {
        paths?.set(array.path, id);
      }
    }

    this.arrayIds.set(array, id);

    return id;
  }
}
