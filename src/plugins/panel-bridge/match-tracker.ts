import { randomBytes } from 'node:crypto';
import type { HelloOk } from './protocol';

/** Largest difference between computed and stored start that still counts as the same match. */
const SAME_MATCH_TOLERANCE_MS = 30_000;

/**
 * Builds a UUIDv7: a 48-bit Unix millisecond timestamp, version 7, the
 * RFC 4122 variant and 74 random bits taken from `random` (10 bytes).
 */
export function uuidv7(nowMs: number, random: Uint8Array): string {
  if (random.length < 10) throw new Error('uuidv7 needs 10 random bytes');
  const bytes = Buffer.alloc(16);
  bytes.writeUIntBE(nowMs, 0, 6);
  bytes.set(random.subarray(0, 10), 6);
  bytes[6] = 0x70 | (bytes[6] & 0x0f);
  bytes[8] = 0x80 | (bytes[8] & 0x3f);
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

/** Options of {@link MatchTracker}. */
export type MatchTrackerOptions = {
  /** Milliseconds clock, injectable for tests. */
  now?: () => number;
  /** Random source, injectable for tests. */
  random?: (size: number) => Uint8Array;
};

/** What the server reports about the running match (`ShowServerInfo`). */
export type RunningMatch = {
  layer: string;
  /** Seconds the match has been running. */
  playTimeSeconds: number;
};

/** Holds the `match_id` of the match in progress. */
export class MatchTracker {
  private matchId: string | null = null;
  private readonly now: () => number;
  private readonly random: (size: number) => Uint8Array;

  constructor(options: MatchTrackerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? randomBytes;
  }

  /** The current `match_id`, `null` before the first match is known. */
  get current(): string | null {
    return this.matchId;
  }

  /** Starts a new match on `NEW_GAME`, live or during the log catch-up. */
  newGame(): string {
    this.matchId = uuidv7(this.now(), this.random(10));
    return this.matchId;
  }

  /**
   * Restores the id saved in `resume.json`. After a resumed start this is the
   * only source of the id besides `NEW_GAME` lines read during the catch-up.
   */
  restore(matchId: string | null): void {
    this.matchId = matchId;
  }

  /**
   * Picks the id after `hello_ok` of a start without a resume point. The
   * panel's active match is kept when the layer is the same and its start,
   * recomputed as `now - playTime`, is within 30 seconds of the stored one;
   * otherwise a new match begins.
   */
  adopt(hello: HelloOk, running: RunningMatch): string {
    const storedStart =
      hello.active_match_started_at === null
        ? Number.NaN
        : Date.parse(hello.active_match_started_at);
    const computedStart = this.now() - running.playTimeSeconds * 1000;
    if (
      hello.active_match_id !== null &&
      hello.active_match_layer === running.layer &&
      Math.abs(computedStart - storedStart) <= SAME_MATCH_TOLERANCE_MS
    ) {
      this.matchId = hello.active_match_id;
      return this.matchId;
    }
    return this.newGame();
  }
}
