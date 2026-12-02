import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVENTS } from '../constants';
import type { PlayerStanding } from '../rnsdb';
import { createFakeState, makePlayer } from '../test/fakes';
import type { BridgeApi } from './panel-bridge/api';
import { registerBridge } from './panel-bridge/api';
import type {
  ClanTagsSync,
  MatchResultSync,
  PlayerRatingRow,
  PlayerRatingsSync,
  StateSyncKind,
  WeekResetSync,
} from './panel-bridge/protocol';

const db = vi.hoisted(() => ({
  applyMatchElo: vi.fn(),
  bulkUpdatePlayerMinute: vi.fn(),
  creatingTimeStamp: vi.fn(),
  getClanSnapshots: vi.fn(),
  getPlayerStandings: vi.fn(),
  pushMatchHistory: vi.fn(),
  updateGames: vi.fn(),
  updateUser: vi.fn(),
}));

vi.mock('../rnsdb', () => db);

import rnsStats, {
  clanTagsData,
  matchPoints,
  playerRef,
  ratingRow,
  weekResetData,
} from './rns-stats';

const STEAM_A = '76561190000000001';
const STEAM_B = '76561190000000002';
const EOS_A = '0123456789abcdef0123456789abcdef';
const SERVER = 'server-1';

const COMBAT = /kill|death|damage|kd|weapon|revive|wound|assist/i;

/** Every key of a value, at any depth. */
function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, item]) => [
      key,
      ...keysOf(item),
    ]);
  }
  return [];
}

const standing = (
  steamID: string,
  over: Partial<PlayerStanding> = {},
): PlayerStanding => ({
  steamID,
  eosID: '',
  rating: { mu: 1500, rd: 100, sigma: 0.06, games: 3, peak: 0, lastAt: 0 },
  points: 40,
  weekPoints: 10,
  weekMatches: 2,
  ...over,
});

describe('payload builders', () => {
  it('rejects references without a valid SteamID64 and drops a bad EOS ID', () => {
    expect(playerRef('123', EOS_A)).toBeNull();
    expect(playerRef(STEAM_A, 'nope')).toEqual({
      steam_id: STEAM_A,
      eos_id: null,
    });
    expect(playerRef(STEAM_A, EOS_A)).toEqual({
      steam_id: STEAM_A,
      eos_id: EOS_A,
    });
  });

  it('builds a rating row from the Glicko state', () => {
    const row = ratingRow(standing(STEAM_A, { eosID: EOS_A }), 'conservative');

    expect(row satisfies PlayerRatingRow | null).toEqual({
      player: { steam_id: STEAM_A, eos_id: EOS_A },
      rating: 1300,
      elo: 1500,
      points: 40,
      week_points: 10,
      week_matches: 2,
    });
    expect(ratingRow(standing('x'), 'mu')).toBeNull();
  });

  it('scores a match from counters, doubling the result for a commander', () => {
    const stats = { kills: 3, revives: 1, death: 2, teamkills: 1 };
    expect(matchPoints({ ...stats, wasCommander: false }, 'won')).toBe(14);
    expect(matchPoints({ ...stats, wasCommander: false }, 'lose')).toBe(-1);
    expect(matchPoints({ ...stats, wasCommander: true }, 'won')).toBe(24);
  });

  it('builds clan_tags from valid clans only, in tag order', () => {
    const data = clanTagsData([
      { tag: 'ZED', members: [{ steamID: STEAM_B, eosID: '' }] },
      { tag: 'ALP', members: [{ steamID: STEAM_A, eosID: EOS_A }] },
      { tag: 'EMPTY', members: [{ steamID: 'bad', eosID: '' }] },
      { tag: ' ', members: [{ steamID: STEAM_A, eosID: '' }] },
    ]);

    expect(data satisfies ClanTagsSync).toEqual({
      clans: [
        {
          tag: 'ALP',
          name: 'ALP',
          members: [{ steam_id: STEAM_A, eos_id: EOS_A }],
        },
        {
          tag: 'ZED',
          name: 'ZED',
          members: [{ steam_id: STEAM_B, eos_id: null }],
        },
      ],
    });
  });

  it('carries no combat field in any kind of data', () => {
    const ratings = {
      period_key: 'all-time',
      rows: [ratingRow(standing(STEAM_A), 'mu')!],
    } satisfies PlayerRatingsSync;
    const reset = weekResetData(Date.now());
    const clans = clanTagsData([
      { tag: 'ALP', members: [{ steamID: STEAM_A, eosID: '' }] },
    ]);

    for (const data of [ratings, reset, clans]) {
      expect(keysOf(data).filter((key) => COMBAT.test(key))).toEqual([]);
    }
  });
});

describe('weekResetData', () => {
  const originalTz = process.env.TZ;
  beforeEach(() => {
    process.env.TZ = 'Europe/Moscow';
  });
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('names the week by the Moscow date of its Monday 06:00', () => {
    const data = weekResetData(new Date('2026-03-02T06:00:00+03:00').getTime());

    expect(data satisfies WeekResetSync).toEqual({
      week_id: '2026-03-02',
      reset_at: '2026-03-02T03:00:00.000Z',
    });
  });

  it('keeps the date across a year boundary', () => {
    expect(
      weekResetData(new Date('2024-12-30T06:00:00+03:00').getTime()).week_id,
    ).toBe('2024-12-30');
    expect(
      weekResetData(new Date('2025-01-06T06:00:00+03:00').getTime()).week_id,
    ).toBe('2025-01-06');
  });
});

type Call = { kind: StateSyncKind; scope: string; data: unknown };

describe('rnsStats state sync', () => {
  let calls: Call[];
  let unregister: () => void;
  let dispose: Array<() => void>;

  const api = (matchId: string | null): BridgeApi => ({
    isConnected: () => true,
    stateSync: (kind, scope, data) => {
      calls.push({ kind, scope, data });
    },
    maintenanceReady: () => true,
    restartRequest: () => true,
    onMaintenancePlan: () => () => {},
    onMaintenanceCancel: () => () => {},
    currentMatchId: () => matchId,
  });

  const start = (matchId: string | null = 'match-1') => {
    calls = [];
    unregister = registerBridge(SERVER, api(matchId));
    const { state, listener } = createFakeState({
      players: [
        makePlayer({ steamID: STEAM_A, eosID: EOS_A, name: 'A', teamID: '1' }),
        makePlayer({ steamID: STEAM_B, name: 'B', teamID: '2' }),
      ],
      currentMap: { level: 'Narva', layer: 'Narva_RAAS_v1' },
    });
    Object.assign(state, { serverId: SERVER });
    void rnsStats.setup({
      state,
      options: { eloEnabled: true, eloMinPlayers: 2, eloDisplayMode: 'mu' },
      logger: state.logger,
      registerDisposable: (d) =>
        dispose.push(typeof d === 'function' ? d : () => d.dispose()),
    });
    return listener;
  };

  const endRound = async (listener: ReturnType<typeof start>) => {
    listener.emit(EVENTS.ROUND_TICKETS, {
      team: '1',
      action: 'won',
      tickets: 120,
    });
    listener.emit(EVENTS.ROUND_TICKETS, {
      team: '2',
      action: 'lose',
      tickets: 0,
    });
    listener.emit(EVENTS.ROUND_ENDED, {});
    await vi.waitFor(() => expect(db.creatingTimeStamp).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
  };

  beforeEach(() => {
    dispose = [];
    for (const fn of Object.values(db)) fn.mockReset();
    db.applyMatchElo.mockResolvedValue(undefined);
    db.pushMatchHistory.mockResolvedValue(undefined);
    db.updateGames.mockResolvedValue(undefined);
    db.creatingTimeStamp.mockResolvedValue(null);
    db.getClanSnapshots.mockResolvedValue(null);
  });

  afterEach(() => {
    for (const fn of dispose) fn();
    unregister();
  });

  it('sends match_result and the changed ratings at round end', async () => {
    db.getPlayerStandings
      .mockResolvedValueOnce([standing(STEAM_A), standing(STEAM_B)])
      .mockResolvedValueOnce([
        standing(STEAM_A, {
          eosID: EOS_A,
          rating: {
            mu: 1520,
            rd: 100,
            sigma: 0.06,
            games: 4,
            peak: 0,
            lastAt: 0,
          },
        }),
        standing(STEAM_B, {
          rating: {
            mu: 1480,
            rd: 100,
            sigma: 0.06,
            games: 4,
            peak: 0,
            lastAt: 0,
          },
        }),
      ]);
    const listener = start();

    await endRound(listener);

    const result = calls.find((call) => call.kind === 'match_result');
    expect(result?.scope).toBe('match-1');
    expect(result?.data as MatchResultSync).toEqual({
      match_id: 'match-1',
      layer: 'Narva_RAAS_v1',
      winner_team: 1,
      tickets: [120, 0],
      players: [
        {
          player: { steam_id: STEAM_A, eos_id: EOS_A },
          team_id: 1,
          points: 10,
          rating_before: 1500,
          rating_after: 1520,
        },
        {
          player: { steam_id: STEAM_B, eos_id: null },
          team_id: 2,
          points: -5,
          rating_before: 1500,
          rating_after: 1480,
        },
      ],
    });
    const ratings = calls.find((call) => call.kind === 'player_ratings');
    expect((ratings?.data as PlayerRatingsSync).rows).toHaveLength(2);
    expect(calls.map((call) => call.kind)).not.toContain('week_reset');
    for (const call of calls) {
      expect(keysOf(call.data).filter((key) => COMBAT.test(key))).toEqual([]);
    }
  });

  it('announces the week reset and then a full ratings snapshot', async () => {
    const resetAt = new Date('2026-03-02T06:00:00+03:00').getTime();
    db.creatingTimeStamp.mockResolvedValue(resetAt);
    db.getPlayerStandings.mockResolvedValue([
      standing(STEAM_A),
      standing(STEAM_B),
    ]);
    const listener = start();

    await endRound(listener);

    const kinds = calls.map((call) => call.kind);
    expect(kinds).toEqual([
      'match_result',
      'week_reset',
      'player_ratings_bulk',
    ]);
    expect(calls[1].scope).toBe((calls[1].data as WeekResetSync).week_id);
  });

  it('skips match_result without a known match id', async () => {
    db.getPlayerStandings.mockResolvedValue([standing(STEAM_A)]);
    const listener = start(null);

    await endRound(listener);

    expect(calls.map((call) => call.kind)).not.toContain('match_result');
  });

  it('does nothing when the panel bridge is not registered', async () => {
    db.getPlayerStandings.mockResolvedValue([standing(STEAM_A)]);
    const listener = start();
    unregister();

    await endRound(listener);

    expect(calls).toEqual([]);
    expect(db.getPlayerStandings).not.toHaveBeenCalled();
  });
});
