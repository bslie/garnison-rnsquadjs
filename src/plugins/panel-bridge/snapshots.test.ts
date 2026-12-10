import type { TServerInfo } from 'squad-rcon';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVENTS, UPDATERS_REJECT_TIMEOUT } from '../../constants';
import { createFakeState, makePlayer, makeSquad } from '../../test/fakes';
import type { TAdmin } from '../../types';
import { Roster, RoundResults, type EnrichEnv } from './enrich';
import type { PendingEvent } from './journal';
import { MatchTracker } from './match-tracker';
import { createSnapshots, type SnapshotOptions } from './snapshots';

const START = new Date('2026-03-01T12:00:00Z');
const FIFTEEN_MINUTES = 15 * 60 * 1000;
const THIRTY_SECONDS = 30 * 1000;

function serverInfo(overrides: Partial<TServerInfo> = {}): TServerInfo {
  return {
    serverName: 'RNS Narva',
    maxPlayers: 100,
    publicQueueLimit: 5,
    reserveSlots: 4,
    playerCount: 2,
    a2sPlayerCount: 2,
    publicQueue: 0,
    reserveQueue: 0,
    currentLayer: 'Narva_AAS_v1',
    nextLayer: 'Narva_RAAS_v1',
    teamOne: 'US',
    teamTwo: 'RGF',
    matchTimeout: 3600,
    matchStartTime: 120,
    gameVersion: '1',
    ...overrides,
  };
}

function harness(initial?: SnapshotOptions['initial']) {
  const { state, commands } = createFakeState();
  const coreListener = state.coreListener;
  const replies = new Map<string, unknown>();
  const roster = new Roster();
  const matches = new MatchTracker();
  const emitted: PendingEvent[] = [];

  const execute = (command: string) => {
    commands.push(command);
    if (replies.has(command)) {
      coreListener.emit(command, replies.get(command));
    }
    return Promise.resolve('');
  };

  const env = (): EnrichEnv => ({
    matches,
    roster,
    rounds: new RoundResults(),
    backfill: false,
    now: new Date(),
  });

  const snapshots = createSnapshots({
    coreListener,
    execute,
    env,
    emit: (events) => emitted.push(...events),
    initial,
  });

  const types = () => emitted.map((event) => event.event_type);
  const reset = () => emitted.splice(0);
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  return {
    coreListener,
    replies,
    commands,
    roster,
    snapshots,
    emitted,
    types,
    reset,
    settle,
  };
}

const ALICE = makePlayer({ name: 'Alice', steamID: '7656119000000001' });
const BOB = makePlayer({
  name: 'Bob',
  steamID: '7656119000000002',
  eosID: 'eos-b',
  teamID: '2',
});
const SQUAD_ONE = makeSquad({ squadID: '1', squadName: 'Alpha' });

describe('createSnapshots', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      now: START,
      toFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'Date',
      ],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('emits nothing for a poll that changed nothing', () => {
    const h = harness();
    h.coreListener.emit(EVENTS.UPDATED_PLAYERS, [ALICE, BOB]);
    h.coreListener.emit(EVENTS.UPDATED_SQUADS, [SQUAD_ONE]);
    h.coreListener.emit(EVENTS.UPDATED_PLAYERS, [ALICE, BOB]);
    h.coreListener.emit(EVENTS.UPDATED_SQUADS, [SQUAD_ONE]);

    expect(h.emitted).toEqual([]);
  });

  it('emits team, squad and role changes of a known player', () => {
    const h = harness();
    h.coreListener.emit(EVENTS.UPDATED_PLAYERS, [ALICE]);
    h.reset();

    h.coreListener.emit(EVENTS.UPDATED_PLAYERS, [
      makePlayer({
        name: 'Alice',
        steamID: '7656119000000001',
        teamID: '2',
        squadID: '3',
        role: 'Squad Leader',
        isLeader: true,
      }),
    ]);

    expect(h.types()).toEqual([
      'PLAYER_TEAM_CHANGED',
      'PLAYER_SQUAD_CHANGED',
      'PLAYER_ROLE_CHANGED',
    ]);
    expect(h.emitted[0].data).toEqual({ from_team: 1, to_team: 2 });
    expect(h.emitted[1].data).toEqual({ team_id: 2, to_squad: 3 });
    expect(h.emitted[2].data).toEqual({
      kit: 'Squad Leader',
      is_squad_leader: true,
    });
  });

  it('keeps the roster in step with every players poll', () => {
    const h = harness();
    h.coreListener.emit(EVENTS.UPDATED_PLAYERS, [ALICE, BOB]);
    h.coreListener.emit(EVENTS.UPDATED_PLAYERS, [BOB]);

    expect(h.roster.byIds(ALICE.steamID, null)).toBeNull();
    expect(h.roster.byIds(BOB.steamID, null)?.name).toBe('Bob');
  });

  it('emits squad updates and disbands', () => {
    const h = harness();
    h.coreListener.emit(EVENTS.UPDATED_SQUADS, [SQUAD_ONE]);
    h.reset();

    h.coreListener.emit(EVENTS.UPDATED_SQUADS, [
      makeSquad({ squadID: '1', squadName: 'Bravo' }),
      makeSquad({ squadID: '2', squadName: 'Charlie' }),
    ]);
    expect(h.types()).toEqual(['SQUAD_UPDATED', 'SQUAD_UPDATED']);
    expect(h.emitted[0].data).toEqual({
      team_id: 1,
      squad_id: 1,
      name: 'Bravo',
      size: 1,
      locked: false,
    });
    h.reset();

    h.coreListener.emit(EVENTS.UPDATED_SQUADS, [
      makeSquad({ squadID: '2', squadName: 'Charlie' }),
    ]);
    expect(h.types()).toEqual(['SQUAD_DISBANDED']);
    expect(h.emitted[0].data).toEqual({ team_id: 1, squad_id: 1 });
  });

  it('emits server info changes from the 30 s poll, not play time', async () => {
    const h = harness({ serverInfo: serverInfo() });
    h.replies.set(EVENTS.SHOW_SERVER_INFO, serverInfo());
    await vi.advanceTimersByTimeAsync(THIRTY_SECONDS);
    expect(h.emitted).toEqual([]);

    h.replies.set(EVENTS.SHOW_SERVER_INFO, serverInfo({ matchStartTime: 150 }));
    await vi.advanceTimersByTimeAsync(THIRTY_SECONDS);
    expect(h.emitted).toEqual([]);

    h.replies.set(
      EVENTS.SHOW_SERVER_INFO,
      serverInfo({
        serverName: 'RNS Narva 2',
        playerCount: 3,
        matchStartTime: 180,
      }),
    );
    await vi.advanceTimersByTimeAsync(THIRTY_SECONDS);
    expect(h.types()).toEqual(['SERVER_INFO_UPDATED']);
    expect(h.emitted[0].data).toMatchObject({
      name: 'RNS Narva 2',
      players: 3,
      layer: 'Narva_AAS_v1',
      next_layer: 'Narva_RAAS_v1',
      play_time_s: 180,
    });
  });

  it('updates teams when ShowServerInfo reports the new factions after the map keyframe', async () => {
    const h = harness({ serverInfo: serverInfo() });
    const currentLayer = 'Narva_RAAS_v1';
    const transitional = serverInfo({ currentLayer });
    h.replies.set(EVENTS.LIST_PLAYERS, []);
    h.replies.set(EVENTS.LIST_SQUADS, []);
    h.replies.set(EVENTS.SHOW_SERVER_INFO, transitional);
    h.coreListener.emit(EVENTS.NEW_GAME, {});
    await h.settle();
    h.reset();

    h.replies.set(EVENTS.SHOW_SERVER_INFO, {
      ...transitional,
      teamOne: 'BAF',
      teamTwo: 'PLA',
    });
    await vi.advanceTimersByTimeAsync(THIRTY_SECONDS);
    expect(h.types()).toEqual(['SNAPSHOT_TEAMS']);
    expect(h.emitted[0].data).toEqual({
      teams: [
        { team_id: 1, faction: 'BAF' },
        { team_id: 2, faction: 'PLA' },
      ],
    });

    await vi.advanceTimersByTimeAsync(THIRTY_SECONDS);
    expect(h.types()).toEqual(['SNAPSHOT_TEAMS']);
  });

  it('waits for a fresh server info reply after a map change timeout', async () => {
    const h = harness({ serverInfo: serverInfo() });
    h.replies.set(EVENTS.LIST_PLAYERS, []);
    h.replies.set(EVENTS.LIST_SQUADS, []);
    h.coreListener.emit(EVENTS.NEW_GAME, {});
    await vi.advanceTimersByTimeAsync(UPDATERS_REJECT_TIMEOUT);
    expect(h.types()).toEqual(['SNAPSHOT_PLAYERS', 'SNAPSHOT_SQUADS']);

    h.reset();
    h.replies.set(
      EVENTS.SHOW_SERVER_INFO,
      serverInfo({ currentLayer: 'Narva_RAAS_v1' }),
    );
    await vi.advanceTimersByTimeAsync(THIRTY_SECONDS);
    expect(h.types()).toEqual(['SERVER_INFO_UPDATED', 'SNAPSHOT_TEAMS']);
  });

  it('emits the admin list only when it changes', () => {
    const h = harness();
    const admins: TAdmin = { '7656119000000001': { Admin: true } };
    h.coreListener.emit(EVENTS.UPDATED_ADMINS, admins);
    h.coreListener.emit(EVENTS.UPDATED_ADMINS, admins);
    expect(h.types()).toEqual(['UPDATED_ADMINS']);

    h.coreListener.emit(EVENTS.UPDATED_ADMINS, {});
    expect(h.types()).toEqual(['UPDATED_ADMINS', 'UPDATED_ADMINS']);
    expect(h.emitted[1].data).toEqual({ admins: [] });
  });

  it('polls server info when a player connects', () => {
    const h = harness();
    h.replies.set(EVENTS.SHOW_SERVER_INFO, serverInfo());
    h.coreListener.emit(EVENTS.PLAYER_CONNECTED, {});

    expect(h.commands).toContain(EVENTS.SHOW_SERVER_INFO);
  });

  it('reads all three on NEW_GAME and then writes a keyframe', async () => {
    const h = harness();
    h.replies.set(EVENTS.LIST_PLAYERS, [ALICE, BOB]);
    h.replies.set(EVENTS.LIST_SQUADS, [SQUAD_ONE]);
    h.replies.set(EVENTS.SHOW_SERVER_INFO, serverInfo());

    h.coreListener.emit(EVENTS.NEW_GAME, {});
    await h.settle();

    expect(h.commands).toEqual(
      expect.arrayContaining([
        EVENTS.LIST_PLAYERS,
        EVENTS.LIST_SQUADS,
        EVENTS.SHOW_SERVER_INFO,
      ]),
    );
    expect(h.types()).toEqual([
      'SNAPSHOT_PLAYERS',
      'SNAPSHOT_SQUADS',
      'SNAPSHOT_TEAMS',
      'SNAPSHOT_SERVER_INFO',
    ]);
  });

  it('writes a keyframe with the state known now', () => {
    const h = harness();
    h.coreListener.emit(EVENTS.UPDATED_PLAYERS, [ALICE]);
    h.reset();

    h.snapshots.keyframe();

    expect(h.emitted[0].data).toEqual({
      players: [
        {
          player: { steam_id: ALICE.steamID, eos_id: 'eos-0' },
          name: 'Alice',
          team_id: 1,
          kit: 'Rifleman',
          is_squad_leader: false,
        },
      ],
    });
  });

  it('writes a keyframe every 15 minutes while players are online', async () => {
    const h = harness();
    h.coreListener.emit(EVENTS.UPDATED_PLAYERS, [ALICE]);
    h.reset();

    await vi.advanceTimersByTimeAsync(FIFTEEN_MINUTES);

    expect(h.types()).toEqual(['SNAPSHOT_PLAYERS']);
  });

  it('writes no periodic keyframe on an empty server', async () => {
    const h = harness();
    h.coreListener.emit(EVENTS.UPDATED_PLAYERS, []);
    h.reset();

    await vi.advanceTimersByTimeAsync(FIFTEEN_MINUTES);

    expect(h.emitted).toEqual([]);
  });

  it('compares the first poll with the state the core read before the bridge', () => {
    const h = harness({ players: [ALICE, BOB], squads: [SQUAD_ONE] });

    h.coreListener.emit(EVENTS.UPDATED_PLAYERS, [
      ALICE,
      { ...BOB, teamID: '1' },
    ]);
    h.coreListener.emit(EVENTS.UPDATED_SQUADS, [SQUAD_ONE]);

    expect(h.types()).toEqual(['PLAYER_TEAM_CHANGED']);
  });

  it('puts the admins read at start into the first keyframe only', () => {
    const admins: TAdmin = { '7656119000000001': { Admin: true } };
    const h = harness({
      players: [ALICE],
      squads: [SQUAD_ONE],
      serverInfo: serverInfo(),
      admins,
    });

    h.snapshots.keyframe();
    expect(h.types()).toEqual([
      'UPDATED_ADMINS',
      'SNAPSHOT_PLAYERS',
      'SNAPSHOT_SQUADS',
      'SNAPSHOT_TEAMS',
      'SNAPSHOT_SERVER_INFO',
    ]);

    h.reset();
    h.snapshots.keyframe();
    h.coreListener.emit(EVENTS.UPDATED_ADMINS, admins);
    expect(h.types()).not.toContain('UPDATED_ADMINS');
  });

  it('does not repeat start admins that changed before the first keyframe', () => {
    const h = harness({ admins: { '7656119000000001': { Admin: true } } });

    h.coreListener.emit(EVENTS.UPDATED_ADMINS, {});
    h.snapshots.keyframe();

    expect(h.types()).toEqual(['UPDATED_ADMINS']);
    expect(h.emitted[0].data).toEqual({ admins: [] });
  });

  it('reads the server info on request', async () => {
    const h = harness();
    h.replies.set(EVENTS.SHOW_SERVER_INFO, serverInfo());

    await expect(h.snapshots.readServerInfo()).resolves.toEqual(serverInfo());
    expect(h.commands).toContain(EVENTS.SHOW_SERVER_INFO);
  });

  it('gives null when the server does not answer', async () => {
    const h = harness();

    const read = h.snapshots.readServerInfo();
    await vi.advanceTimersByTimeAsync(UPDATERS_REJECT_TIMEOUT);

    await expect(read).resolves.toBeNull();
  });

  it('stops listening and polling after stop()', async () => {
    const h = harness();
    h.coreListener.emit(EVENTS.UPDATED_PLAYERS, [ALICE]);
    h.reset();

    h.snapshots.stop();
    h.coreListener.emit(EVENTS.UPDATED_PLAYERS, [BOB]);
    await vi.advanceTimersByTimeAsync(FIFTEEN_MINUTES);

    expect(h.emitted).toEqual([]);
    expect(h.commands).not.toContain(EVENTS.SHOW_SERVER_INFO);
  });
});
