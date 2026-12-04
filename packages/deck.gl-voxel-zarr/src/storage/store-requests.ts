import { type AbsolutePath, defineStoreExtension, type GetOptions, type RangeQuery } from 'zarrita';

import type { OpenZarrStoreOptions, ZarrStore, ZarrStoreInput } from './store-types.js';

interface ReadCancellationOptions {
  readonly signal?: AbortSignal;
  /**
   * Returns the cancellation signal for the batch that starts a read.
   * A batch is a group of reads that the reader can cancel together.
   * A resumed reader can supply a new batch signal without replacing the store.
   */
  readonly getBatchSignal?: () => AbortSignal;
}

/** Creates a fetch handler with optional retries for URL-backed stores. */
export function createFetchHandler(
  options: Pick<OpenZarrStoreOptions, 'fetch' | 'retry'>,
): (request: Request) => Promise<Response> {
  // FetchStore calls its handler as an object method. Keep the browser's fetch
  // bound to globalThis rather than letting that store become its receiver.
  const fetcher = options.fetch ?? ((request: Request) => globalThis.fetch(request));

  return options.retry ? (request) => fetchWithRetries(request, fetcher) : fetcher;
}

/**
 * Sends a request with at most three attempts.
 * Retries fetch errors and responses with HTTP 429 or a 5xx status.
 * A 404 means a missing Zarr key so it is returned without a retry.
 * Each attempt has a 30 second timeout. The caller's signal can cancel the request.
 * @throws If the caller cancels or the final retry fails.
 */
async function fetchWithRetries(
  request: Request,
  fetcher: (request: Request) => Promise<Response>,
): Promise<Response> {
  let lastError: unknown;

  for (let attempt = 0; attempt < 3; attempt++) {
    request.signal.throwIfAborted();

    try {
      const response = await fetcher(
        new Request(request, {
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
        }),
      );

      if (response.status < 500 && response.status !== 429) {
        return response;
      }

      await response.body?.cancel();
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      request.signal.throwIfAborted();
      lastError = error;
    }

    if (attempt < 2) {
      await new Promise<void>((resolve) => setTimeout(resolve, 200 * 2 ** attempt));
    }
  }

  throw new Error('Zarr request failed after three attempts.', { cause: lastError });
}

/**
 * Returns a store with asynchronous reads and cancellation checks before and after each read.
 * Zarrita preserves the store's other methods and array extensions.
 * The caller keeps ownership of the input store.
 * An optional wrapper signal applies to every read. Each read also keeps its own request signal.
 * Starting a later request does not change an earlier request's signal.
 */
export function withReadCancellation(
  store: Exclude<ZarrStoreInput, string>,
  options: ReadCancellationOptions = {},
): ZarrStore {
  const getReadOptions = (readOptions?: GetOptions): GetOptions => {
    const signals = [options.signal, readOptions?.signal, options.getBatchSignal?.()].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );
    const first = signals[0];

    return {
      ...readOptions,
      ...(first && { signal: signals.length === 1 ? first : AbortSignal.any(signals) }),
    };
  };
  const getRange = store.getRange?.bind(store);
  const extendStore = defineStoreExtension(() => ({
    async get(path, readOptions) {
      const combinedOptions = getReadOptions(readOptions);

      combinedOptions.signal?.throwIfAborted();

      const bytes = await store.get(path, combinedOptions);

      combinedOptions.signal?.throwIfAborted();

      return bytes;
    },
    ...(getRange
      ? {
          async getRange(path: AbsolutePath, range: RangeQuery, readOptions?: GetOptions) {
            const combinedOptions = getReadOptions(readOptions);

            combinedOptions.signal?.throwIfAborted();

            const bytes = await getRange(path, range, combinedOptions);

            combinedOptions.signal?.throwIfAborted();

            return bytes;
          },
        }
      : {}),
  }));

  // Both overridden read methods return promises even for a synchronous input store.
  // Zarrita's extension helper only declares asynchronous inputs in its types.
  const wrap = extendStore as (store: Exclude<ZarrStoreInput, string>) => ZarrStore;

  return wrap(store);
}
