import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlayerStanding } from '../../rnsdb';
import type { TPlugin } from '../../types';
import { makePlayer } from '../fakes';
import {
  createRig,
  disposeRig,
  eventsOf,
  newGameLine,
  playerIds,
  startServer,
  TOKEN,
  until,
  type Rig,
} from './harness';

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

vi.mock('../../rnsdb', () => db);

vi.setConfig({ testTimeout: 20_000 });

const SERVER = '8f0d4c2e-1b7a-4c9e-a3d5-6e2f0b9c1a47';
const COMBAT = /kill|death|damage|kd|weapon|revive|wound|assist/i;

let rig: Rig;

const stats: TPlugin = {
  name: 'rnsStats',
  enabled: true,
  options: {
    eloEnabled: true,
    eloMinPlayers: 2,
    eloDisplayMode: 'mu',
  } as unknown as TPlugin['options'],
};

const standing = (n: number, mu = 1500): PlayerStanding => ({
  steamID: playerIds(n).steam,
  eosID: playerIds(n).eos,
  rating: { mu, rd: 100, sigma: 0.06, games: 3, peak: 0, lastAt: 0 },
  points: 40,
  weekPoints: 10,
  weekMatches: 2,
});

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

beforeEach(() => {
  for (const fn of Object.values(db)) fn.mockReset();
  db.applyMatchElo.mockResolvedValue(undefined);
  db.pushMatchHistory.mockResolvedValue(undefined);
  db.updateGames.mockResolvedValue(undefined);
  db.creatingTimeStamp.mockResolvedValue(null);
  db.getClanSnapshots.mockResolvedValue(null);
  db.getPlayerStandings.mockResolvedValue([standing(1), standing(2, 1520)]);
});

afterEach(async () => {
  await disposeRig(rig);
});

describe('state sync from rnsStats', () => {
  it('reaches the panel with the match of the log and without combat fields', async () => {
    const resetAt = new Date('2026-03-02T06:00:00+03:00').getTime();
    db.creatingTimeStamp.mockResolvedValue(resetAt);
    rig = await createRig({ [SERVER]: TOKEN });
    const server = await startServer(rig, {
      id: 1,
      serverId: SERVER,
      players: [
        makePlayer({
          eosID: playerIds(1).eos,
          steamID: playerIds(1).steam,
          name: 'One',
          teamID: '1',
        }),
        makePlayer({
          eosID: playerIds(2).eos,
          steamID: playerIds(2).steam,
          name: 'Two',
          teamID: '2',
        }),
      ],
      plugins: [stats],
      fake: { currentMap: { level: 'Narva', layer: 'Narva_AAS_v1' } },
    });
    await until(() => rig.panel.caughtUp(SERVER));
    server.write(newGameLine(1));
    await until(() => eventsOf(rig.panel, SERVER, 'NEW_GAME').length === 1);
    const [{ ctx }] = eventsOf(rig.panel, SERVER, 'NEW_GAME');

    const { listener } = server.state;
    listener.emit('ROUND_TICKETS', { team: '1', action: 'won', tickets: 120 });
    listener.emit('ROUND_TICKETS', { team: '2', action: 'lose', tickets: 0 });
    listener.emit('ROUND_ENDED', {});
    await until(() => rig.panel.stateSyncs(SERVER).length >= 3);

    const syncs = rig.panel.stateSyncs(SERVER);
    expect(syncs.map((sync) => sync.kind)).toEqual([
      'match_result',
      'week_reset',
      'player_ratings_bulk',
    ]);
    expect(syncs[0].data).toMatchObject({
      match_id: ctx.match_id,
      winner_team: 1,
      tickets: [120, 0],
    });
    for (const sync of syncs) {
      expect(keysOf(sync.data).filter((key) => COMBAT.test(key))).toEqual([]);
    }
  });
});
