interface PendingRead<T> {
  readonly controller: AbortController;
  readonly promise: Promise<T>;
  priority: number;
  subscribers: number;
  settled: boolean;
  started: boolean;
  start?: () => void;
}

/**
 * Limits cached bytes and the number of loads running at once.
 * Pending loads are outside maxBytes. The byteLength callback measures each cached entry.
 * The loader must pass its signal to I/O and stop when cancelled.
 * The shared signal aborts when the last caller cancels or the cache is cleared.
 */
export interface ChunkCacheOptions<K, T> {
  readonly maxBytes: number;
  /**
   * Maximum loads running at once.
   * @default 6
   */
  readonly maxRequests?: number;
  readonly load: (key: K, signal: AbortSignal) => Promise<T>;
  readonly byteLength: (value: T) => number;
}

/**
 * Requests for the same key share one load and receive the same value.
 * Cancelling one request keeps the load running if another caller still needs it.
 * When the byte budget is exceeded the least recently used values are removed first.
 */
export class ChunkCache<K, T> {
  private readonly values = new Map<K, T>();
  private readonly pending = new Map<K, PendingRead<T>>();
  private readonly queue: PendingRead<T>[] = [];
  private queueDirty = false;
  private drainScheduled = false;
  private bytes = 0;
  private active = 0;
  private readonly maxRequests: number;

  constructor(private readonly options: ChunkCacheOptions<K, T>) {
    this.maxRequests = options.maxRequests ?? 6;

    if (
      !Number.isSafeInteger(options.maxBytes) ||
      options.maxBytes < 0 ||
      !Number.isSafeInteger(this.maxRequests) ||
      this.maxRequests < 1
    ) {
      throw new Error(
        'Cache bytes must be nonnegative and maxRequests must be a positive integer.',
      );
    }
  }

  /** Number of cached entries. Pending reads are excluded. */
  get size(): number {
    return this.values.size;
  }

  /** Checks whether the key is already cached. */
  has(key: K): boolean {
    return this.values.has(key);
  }

  /** Bytes used by cached entries. Pending loads are excluded. */
  get byteLength(): number {
    return this.bytes;
  }

  /** Checks loading status without starting a read or changing eviction order. */
  getStatus(key: K): 'cached' | 'loading' | 'queued' | 'missing' {
    if (this.values.has(key)) {
      return 'cached';
    }

    const pending = this.pending.get(key);

    return pending ? (pending.started ? 'loading' : 'queued') : 'missing';
  }

  /**
   * Lower priority numbers start first. Priorities must be finite.
   * A new request for a queued key can move that shared load forward.
   */
  async read(key: K, signal: AbortSignal, priority = 0): Promise<T> {
    signal.throwIfAborted();

    if (!Number.isFinite(priority)) {
      throw new Error('Cache read priority must be finite.');
    }

    const cached = this.values.get(key);

    if (cached !== undefined) {
      this.values.delete(key);
      this.values.set(key, cached);

      return cached;
    }

    let entry = this.pending.get(key);

    if (!entry) {
      const controller = new AbortController();
      const created: PendingRead<T> = {
        controller,
        priority,
        subscribers: 0,
        settled: false,
        started: false,
        promise: Promise.resolve()
          .then(async () => {
            controller.signal.throwIfAborted();
            await this.acquire(created);
            controller.signal.throwIfAborted();

            const value = await this.options.load(key, controller.signal);

            controller.signal.throwIfAborted();

            const bytes = this.options.byteLength(value);

            if (!Number.isSafeInteger(bytes) || bytes < 0) {
              throw new Error('Cached byte lengths must be nonnegative safe integers.');
            }

            if (bytes <= this.options.maxBytes) {
              this.values.set(key, value);
              this.bytes += bytes;

              for (const [oldKey, oldValue] of this.values) {
                if (this.bytes <= this.options.maxBytes) {
                  break;
                }

                this.values.delete(oldKey);
                this.bytes -= this.options.byteLength(oldValue);
              }
            }

            return value;
          })
          .finally(() => {
            created.settled = true;

            if (this.pending.get(key) === created) {
              this.pending.delete(key);
            }

            if (created.started) {
              this.active--;
            }

            this.drain();
          }),
      };

      entry = created;
      this.pending.set(key, entry);
    }

    if (priority < entry.priority) {
      entry.priority = priority;
      this.queueDirty = true;
    }

    return this.subscribe(key, entry, signal);
  }

  /** Cancels pending reads and removes cached values. The cache can be used again. */
  clear(): void {
    for (const entry of this.pending.values()) {
      entry.controller.abort();
    }

    this.pending.clear();
    this.values.clear();
    this.bytes = 0;
  }

  private acquire(entry: PendingRead<T>): Promise<void> {
    return new Promise((resolve) => {
      const abort = (): void => {
        const index = this.queue.indexOf(entry);

        if (index !== -1) {
          this.queue.splice(index, 1);
        }

        resolve();
      };

      entry.start = () => {
        entry.controller.signal.removeEventListener('abort', abort);
        resolve();
      };
      entry.controller.signal.addEventListener('abort', abort, { once: true });
      this.queue.push(entry);
      this.queueDirty = true;

      if (entry.controller.signal.aborted) {
        abort();
      }

      // Zarrita can enqueue several chunks in one turn. Wait until that batch
      // is queued so its first request also follows priority rather than array order.
      if (!this.drainScheduled) {
        this.drainScheduled = true;
        queueMicrotask(() => {
          this.drainScheduled = false;
          this.drain();
        });
      }
    });
  }

  private drain(): void {
    while (this.active < this.maxRequests) {
      if (this.queueDirty) {
        this.queue.sort((left, right) => left.priority - right.priority);
        this.queueDirty = false;
      }

      const next = this.queue.shift();

      if (!next) {
        break;
      }

      if (!next.controller.signal.aborted && next.start) {
        next.started = true;
        this.active++;
        next.start();
      }
    }
  }

  private subscribe(key: K, entry: PendingRead<T>, signal: AbortSignal): Promise<T> {
    const subscriberSignal = AbortSignal.any([signal, entry.controller.signal]);

    entry.subscribers++;

    return new Promise((resolve, reject) => {
      let finished = false;
      const finish = (complete: () => void): void => {
        if (finished) {
          return;
        }

        finished = true;
        subscriberSignal.removeEventListener('abort', abort);
        entry.subscribers--;

        if (!entry.settled && entry.subscribers === 0) {
          entry.controller.abort(subscriberSignal.reason);

          if (this.pending.get(key) === entry) {
            this.pending.delete(key);
          }
        }

        complete();
      };
      const abort = (): void => finish(() => reject(subscriberSignal.reason));

      subscriberSignal.addEventListener('abort', abort, { once: true });
      entry.promise.then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error)),
      );

      if (subscriberSignal.aborted) {
        abort();
      }
    });
  }
}
