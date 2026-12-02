import { describe, expect, it } from 'vitest';
import { MatchTracker, uuidv7 } from './match-tracker';
import type { HelloOk } from './protocol';

const UUID_V7 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const NOW = Date.parse('2026-03-01T12:00:00Z');

function hello(overrides: Partial<HelloOk> = {}): HelloOk {
  return {
    cursor: null,
    next_run: 1,
    active_match_id: '0192f000-0000-7000-8000-000000000001',
    active_match_layer: 'Narva_AAS_v1',
    active_match_started_at: new Date(NOW - 600_000).toISOString(),
    ...overrides,
  };
}

function tracker(now = NOW) {
  let counter = 0;
  return new MatchTracker({
    now: () => now,
    random: (size) => new Uint8Array(size).fill(++counter),
  });
}

describe('uuidv7', () => {
  it('sets the timestamp, version 7 and the RFC 4122 variant', () => {
    const id = uuidv7(0x0123456789ab, new Uint8Array(10).fill(0xff));
    expect(id).toMatch(UUID_V7);
    expect(id.startsWith('01234567-89ab-7')).toBe(true);
    expect(id.slice(19, 20)).toBe('b');
  });

  it('keeps ids ordered by time', () => {
    const random = new Uint8Array(10).fill(0xff);
    const ids = [NOW + 2000, NOW, NOW + 1000].map((ms) => uuidv7(ms, random));
    expect([...ids].sort()).toEqual([ids[1], ids[2], ids[0]]);
  });

  it('rejects too few random bytes', () => {
    expect(() => uuidv7(NOW, new Uint8Array(9))).toThrow(/10 random bytes/);
  });

  it('draws real random bytes by default', () => {
    const first = new MatchTracker().newGame();
    const second = new MatchTracker().newGame();
    expect(first).toMatch(UUID_V7);
    expect(second).not.toBe(first);
  });
});

describe('MatchTracker', () => {
  it('has no match before anything happens', () => {
    expect(tracker().current).toBeNull();
  });

  it('starts a new match on every NEW_GAME', () => {
    const t = tracker();
    const first = t.newGame();
    const second = t.newGame();
    expect(first).toMatch(UUID_V7);
    expect(second).not.toBe(first);
    expect(t.current).toBe(second);
  });

  it('takes the id from resume.json after a resumed start', () => {
    const t = tracker();
    t.restore('0192f000-0000-7000-8000-0000000000aa');
    expect(t.current).toBe('0192f000-0000-7000-8000-0000000000aa');
    const next = t.newGame();
    expect(t.current).toBe(next);
  });

  it('reuses the active match when the layer and start agree', () => {
    const t = tracker();
    const id = t.adopt(hello(), {
      layer: 'Narva_AAS_v1',
      playTimeSeconds: 600,
    });
    expect(id).toBe('0192f000-0000-7000-8000-000000000001');
    expect(t.current).toBe(id);
  });

  it('reuses the match at exactly 30 seconds and not at 31', () => {
    const edge = tracker().adopt(hello(), {
      layer: 'Narva_AAS_v1',
      playTimeSeconds: 630,
    });
    expect(edge).toBe('0192f000-0000-7000-8000-000000000001');

    const early = tracker().adopt(hello(), {
      layer: 'Narva_AAS_v1',
      playTimeSeconds: 570,
    });
    expect(early).toBe('0192f000-0000-7000-8000-000000000001');

    const over = tracker().adopt(hello(), {
      layer: 'Narva_AAS_v1',
      playTimeSeconds: 631,
    });
    expect(over).not.toBe('0192f000-0000-7000-8000-000000000001');
    expect(over).toMatch(UUID_V7);
  });

  it('starts a new match when the layer differs', () => {
    const id = tracker().adopt(hello(), {
      layer: 'Yehorivka_RAAS_v2',
      playTimeSeconds: 600,
    });
    expect(id).not.toBe('0192f000-0000-7000-8000-000000000001');
  });

  it('starts a new match when the panel has no active match', () => {
    const t = tracker();
    const id = t.adopt(
      hello({
        active_match_id: null,
        active_match_layer: null,
        active_match_started_at: null,
      }),
      { layer: 'Narva_AAS_v1', playTimeSeconds: 600 },
    );
    expect(id).toMatch(UUID_V7);
    expect(t.current).toBe(id);
  });

  it('starts a new match when the stored start is missing', () => {
    const id = tracker().adopt(hello({ active_match_started_at: null }), {
      layer: 'Narva_AAS_v1',
      playTimeSeconds: 600,
    });
    expect(id).not.toBe('0192f000-0000-7000-8000-000000000001');
  });
});
