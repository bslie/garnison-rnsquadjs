import { createHash } from 'node:crypto';
import type { Logger } from '../../logger';
import type { OutgoingFrame } from './client';
import type { StateSync, StateSyncData, StateSyncKind } from './protocol';

/** Frames kept for the panel at most; older ones are dropped on overflow. */
export const DEFAULT_MAX_QUEUED = 256;

/** `data` of one `state_sync` kind. */
export type SyncDataOf<K extends StateSyncKind> = Extract<
  StateSyncData,
  { kind: K }
>['data'];

type Json = unknown;

/** JSON with object keys sorted, so equal values always serialise equally. */
function canonical(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, Json>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * The idempotency key of a sync: kind, the scope it applies to (match, period
 * or week) and a hash of its content. `at` is added for kinds whose content
 * can legitimately repeat later (a rating returning to an earlier value), so
 * the panel's receipt of the earlier frame does not swallow the new one.
 */
export function idempotencyKey(
  kind: StateSyncKind,
  scope: string,
  data: unknown,
  at?: number,
): string {
  const hash = createHash('sha256')
    .update(canonical(data))
    .digest('hex')
    .slice(0, 16);
  return [kind, scope, at === undefined ? null : String(at), hash]
    .filter((part) => part !== null)
    .join(':');
}

const REPEATABLE: ReadonlySet<StateSyncKind> = new Set([
  'player_ratings',
  'player_ratings_bulk',
  'clan_tags',
]);

type Entry = { frame: StateSync; sent: boolean };

export type StateSyncQueueOptions = {
  /** Sends one frame on the live connection; `false` when there is none. */
  send: (frame: Extract<OutgoingFrame, { type: 'state_sync' }>) => boolean;
  logger: Logger;
  maxItems?: number;
  now?: () => number;
};

/**
 * FIFO of `state_sync` frames kept until the panel acknowledges them. Frames
 * go out while the connection is up and are all sent again after a reconnect.
 *
 * The queue lives in memory only. A crash loses what was not acknowledged;
 * that is accepted because the periodic snapshots re-send ratings (with the
 * zeroed weekly economy) and clans in full, while a journal of its own would
 * cost more than it protects.
 */
export class StateSyncQueue {
  private entries: Entry[] = [];
  private readonly maxItems: number;
  private readonly now: () => number;

  constructor(private readonly options: StateSyncQueueOptions) {
    this.maxItems = options.maxItems ?? DEFAULT_MAX_QUEUED;
    this.now = options.now ?? Date.now;
  }

  /** Frames not acknowledged yet. */
  get size(): number {
    return this.entries.length;
  }

  /** Keys of the frames not acknowledged yet, oldest first. */
  get keys(): string[] {
    return this.entries.map((entry) => entry.frame.idempotency_key);
  }

  /** Queues a frame and sends it if connected; returns its key. */
  enqueue<K extends StateSyncKind>(
    kind: K,
    scope: string,
    data: SyncDataOf<K>,
  ): string {
    const key = idempotencyKey(
      kind,
      scope,
      data,
      REPEATABLE.has(kind) ? this.now() : undefined,
    );
    if (this.entries.some((entry) => entry.frame.idempotency_key === key)) {
      return key;
    }
    const frame = { idempotency_key: key, kind, data } as StateSync;
    this.entries.push({ frame, sent: false });
    this.trim();
    this.flush();
    return key;
  }

  /** Sends every frame not sent on this connection yet, oldest first. */
  flush(): void {
    for (const entry of this.entries) {
      if (entry.sent) continue;
      if (!this.options.send({ type: 'state_sync', ...entry.frame })) return;
      entry.sent = true;
    }
  }

  /** A connection became ready: everything unacknowledged goes out again. */
  resume(): void {
    for (const entry of this.entries) entry.sent = false;
    this.flush();
  }

  /** Removes the acknowledged frame. */
  acknowledge(key: string): void {
    this.entries = this.entries.filter(
      (entry) => entry.frame.idempotency_key !== key,
    );
  }

  /**
   * Keeps the queue within bounds. `player_ratings` go first: the periodic
   * `player_ratings_bulk` carries the whole period anyway. Only when none is
   * left does the oldest frame of any other kind go.
   */
  private trim(): void {
    while (this.entries.length > this.maxItems) {
      let index = this.entries.findIndex(
        (entry) => entry.frame.kind === 'player_ratings',
      );
      if (index < 0) index = 0;
      const [dropped] = this.entries.splice(index, 1);
      this.options.logger.warn(
        `panel bridge: state sync queue full, dropped ${dropped.frame.kind}`,
      );
    }
  }
}
