import type { Journal } from './journal';
import type { BridgeEvent, Cursor } from './protocol';

/** Size of the chunks the journal is read in. */
export const BACKFILL_CHUNK_BYTES = 256 * 1024;

/** Options of {@link backfill}. */
export type BackfillOptions = {
  /** Average read rate; unlimited when omitted. */
  maxBytesPerSecond?: number;
  chunkBytes?: number;
  /** Milliseconds clock, injectable for tests. */
  now?: () => number;
  /** Waits `ms` milliseconds, injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const yieldToEventLoop = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Streams the durable journal events after `after` in chunks of about
 * `chunkBytes`. Between chunks it yields to the event loop and, when
 * `maxBytesPerSecond` is set, waits so that the average rate stays below it.
 * A token bucket holds at most one second of budget, so bursts stay bounded.
 */
export async function* backfill(
  journal: Journal,
  after: Cursor | null,
  options: BackfillOptions = {},
): AsyncGenerator<BridgeEvent[]> {
  const rate = options.maxBytesPerSecond;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  let tokens = rate ?? 0;
  let refilled = now();

  const refill = () => {
    const current = now();
    if (rate !== undefined) {
      tokens = Math.min(rate, tokens + ((current - refilled) / 1000) * rate);
    }
    refilled = current;
  };

  for await (const chunk of journal.unsent(
    after,
    options.chunkBytes ?? BACKFILL_CHUNK_BYTES,
  )) {
    if (rate !== undefined) {
      refill();
      tokens -= Buffer.byteLength(JSON.stringify(chunk));
      if (tokens < 0) {
        await sleep(Math.ceil((-tokens / rate) * 1000));
        refill();
      }
    }
    await yieldToEventLoop();
    yield chunk;
  }
}
