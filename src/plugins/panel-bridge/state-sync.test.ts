import { describe, expect, it } from 'vitest';
import { createLogger } from '../../logger';
import type { PlayerRatingsSync, WeekResetSync } from './protocol';
import { idempotencyKey, StateSyncQueue } from './state-sync';

const logger = createLogger('test', false);

const reset = (week: string): WeekResetSync => ({
  week_id: week,
  reset_at: `${week}T03:00:00.000Z`,
});

const ratings = (points: number): PlayerRatingsSync => ({
  period_key: 'all-time',
  rows: [
    {
      player: { steam_id: '76561190000000001', eos_id: null },
      rating: 1000,
      elo: 1200,
      points,
      week_points: 0,
      week_matches: 0,
    },
  ],
});

function setup(options: { maxItems?: number } = {}) {
  const sent: string[] = [];
  let connected = false;
  let now = 1000;
  const queue = new StateSyncQueue({
    send: (frame) => {
      if (!connected) return false;
      sent.push(frame.idempotency_key);
      return true;
    },
    logger,
    now: () => now,
    ...options,
  });
  return {
    queue,
    sent,
    connect: () => {
      connected = true;
      queue.resume();
    },
    disconnect: () => {
      connected = false;
    },
    tick: () => {
      now += 1;
    },
  };
}

describe('idempotencyKey', () => {
  it('is the same for equal data whatever the key order', () => {
    const a = idempotencyKey('week_reset', 'w1', {
      week_id: 'w1',
      reset_at: 'x',
    });
    const b = idempotencyKey('week_reset', 'w1', {
      reset_at: 'x',
      week_id: 'w1',
    });
    expect(a).toBe(b);
    expect(a).toMatch(/^week_reset:w1:[0-9a-f]{16}$/);
  });

  it('differs when the content or the scope differs', () => {
    const base = idempotencyKey('week_reset', 'w1', reset('w1'));
    expect(idempotencyKey('week_reset', 'w1', reset('w2'))).not.toBe(base);
    expect(idempotencyKey('week_reset', 'w2', reset('w1'))).not.toBe(base);
  });
});

describe('StateSyncQueue', () => {
  it('holds frames while disconnected and sends them in order on resume', () => {
    const { queue, sent, connect } = setup();
    const first = queue.enqueue('week_reset', 'w1', reset('w1'));
    const second = queue.enqueue('week_reset', 'w2', reset('w2'));
    expect(sent).toEqual([]);

    connect();

    expect(sent).toEqual([first, second]);
  });

  it('sends a frame at once while connected', () => {
    const { queue, sent, connect } = setup();
    connect();

    const key = queue.enqueue('week_reset', 'w1', reset('w1'));

    expect(sent).toEqual([key]);
  });

  it('sends unacknowledged frames again after a reconnect and drops acknowledged ones', () => {
    const { queue, sent, connect, disconnect } = setup();
    connect();
    const first = queue.enqueue('week_reset', 'w1', reset('w1'));
    const second = queue.enqueue('week_reset', 'w2', reset('w2'));
    queue.acknowledge(first);
    disconnect();

    connect();

    expect(sent).toEqual([first, second, second]);
    expect(queue.keys).toEqual([second]);
  });

  it('keeps one frame for a repeated key', () => {
    const { queue, sent, connect } = setup();
    connect();

    const a = queue.enqueue('week_reset', 'w1', reset('w1'));
    const b = queue.enqueue('week_reset', 'w1', reset('w1'));

    expect(a).toBe(b);
    expect(queue.size).toBe(1);
    expect(sent).toEqual([a]);
  });

  it('ignores the acknowledgement of an unknown key', () => {
    const { queue } = setup();
    queue.enqueue('week_reset', 'w1', reset('w1'));

    queue.acknowledge('week_reset:other:0000000000000000');

    expect(queue.size).toBe(1);
  });

  it('gives a rating state that returns to an earlier value a new key', () => {
    const { queue, tick } = setup();
    const first = queue.enqueue('player_ratings', 'all-time', ratings(5));
    tick();
    queue.enqueue('player_ratings', 'all-time', ratings(6));
    tick();
    const third = queue.enqueue('player_ratings', 'all-time', ratings(5));

    expect(third).not.toBe(first);
    expect(queue.size).toBe(3);
  });

  it('drops the oldest player_ratings first when full', () => {
    const { queue, tick } = setup({ maxItems: 3 });
    const keep = queue.enqueue('week_reset', 'w1', reset('w1'));
    tick();
    queue.enqueue('player_ratings', 'all-time', ratings(1));
    tick();
    const newer = queue.enqueue('player_ratings', 'all-time', ratings(2));
    tick();

    const newest = queue.enqueue('player_ratings', 'all-time', ratings(3));

    expect(queue.keys).toEqual([keep, newer, newest]);
  });

  it('drops the oldest frame of any kind when no player_ratings is left', () => {
    const { queue } = setup({ maxItems: 2 });
    queue.enqueue('week_reset', 'w1', reset('w1'));
    const second = queue.enqueue('week_reset', 'w2', reset('w2'));

    const third = queue.enqueue('week_reset', 'w3', reset('w3'));

    expect(queue.keys).toEqual([second, third]);
  });
});
