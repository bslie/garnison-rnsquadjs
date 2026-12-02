import fs from 'node:fs';
import path from 'node:path';
import type { TServerInfo } from 'squad-rcon';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../plugins/panel-bridge/api';
import { channelEvent, Journal } from '../../plugins/panel-bridge/journal';
import {
  broadcastLine,
  broadcasts,
  createRig,
  disposeRig,
  eventsOf,
  newGameLine,
  observe,
  startServer,
  TOKEN,
  until,
  type Rig,
} from './harness';

const ONE = '8f0d4c2e-1b7a-4c9e-a3d5-6e2f0b9c1a47';
const TWO = '3b6f1a90-52c4-4d8e-9f17-0a4c2d7e8b13';
const ACTIVE_MATCH = '018f3a52-7c1d-7e30-8a41-5b9d6c2e4f70';

vi.setConfig({ testTimeout: 20_000 });

let rig: Rig;

afterEach(async () => {
  await disposeRig(rig);
});

function serverInfo(layer: string, playTime: number): TServerInfo {
  return {
    serverName: 'Test server',
    maxPlayers: 100,
    publicQueueLimit: 25,
    reserveSlots: 0,
    playerCount: 0,
    a2sPlayerCount: 0,
    publicQueue: 0,
    reserveQueue: 0,
    currentLayer: layer,
    nextLayer: '',
    teamOne: 'USA',
    teamTwo: 'RGF',
    matchTimeout: 0,
    matchStartTime: playTime,
    gameVersion: '10.6',
  };
}

describe('two servers in one process', () => {
  it('gives each its own connection and journal and isolates a failing listener', async () => {
    rig = await createRig({ [ONE]: TOKEN, [TWO]: TOKEN });
    const one = await startServer(rig, { id: 1, serverId: ONE });
    const two = await startServer(rig, { id: 2, serverId: TWO });
    await until(() => rig.panel.caughtUp(ONE) && rig.panel.caughtUp(TWO));

    one.state.listener.on('ADMIN_BROADCAST', () => {
      throw new Error('plugin bug');
    });
    const after = observe(one, 'ADMIN_BROADCAST');
    one.write(broadcastLine(1, 'to one'));
    two.write(broadcastLine(2, 'to two'));
    await until(
      () =>
        broadcasts(rig.panel, ONE).length === 1 &&
        broadcasts(rig.panel, TWO).length === 1,
    );

    expect(broadcasts(rig.panel, ONE)).toEqual(['to one']);
    expect(broadcasts(rig.panel, TWO)).toEqual(['to two']);
    expect(after).toHaveLength(1);
    expect(one.listenerErrors).toHaveLength(1);
    expect(two.listenerErrors).toEqual([]);
    expect(rig.panel.framesOf(ONE, 'hello')).toHaveLength(1);
    expect(rig.panel.framesOf(TWO, 'hello')).toHaveLength(1);
    expect(getBridge(ONE)).toBeDefined();
    expect(getBridge(ONE)).not.toBe(getBridge(TWO));
    expect(fs.existsSync(path.join(rig.journalDir, ONE))).toBe(true);
    expect(fs.existsSync(path.join(rig.journalDir, TWO))).toBe(true);
  });
});

describe('run choice', () => {
  it('opens the run the panel names when there is no journal', async () => {
    rig = await createRig({
      [ONE]: { token: TOKEN, cursor: { run: 3, seq: 10 } },
    });
    await startServer(rig, { id: 1, serverId: ONE });
    await until(() => rig.panel.caughtUp(ONE));

    const events = rig.panel.events(ONE);
    expect(events[0].event_type).toBe('BRIDGE_STARTED');
    expect(events.map((event) => event.run)).toEqual(events.map(() => 4));
    expect(events[0].seq).toBe(1);
  });

  it('continues its own run and sequence after a restart', async () => {
    rig = await createRig({ [ONE]: TOKEN });
    const first = await startServer(rig, { id: 1, serverId: ONE });
    await until(() => rig.panel.caughtUp(ONE));
    await first.stop();

    await startServer(rig, { id: 1, serverId: ONE });
    await until(
      () =>
        eventsOf(rig.panel, ONE, 'BRIDGE_BACKFILL').length === 2 &&
        rig.panel.caughtUp(ONE),
    );

    const events = rig.panel.events(ONE);
    expect(new Set(events.map((event) => event.run))).toEqual(new Set([1]));
    expect(events.map((event) => event.seq)).toEqual(
      events.map((_, index) => index + 1),
    );
  });

  it('never sends a segment that belongs to another server', async () => {
    rig = await createRig({ [ONE]: TOKEN });
    const foreign = Journal.open({
      dir: rig.journalDir,
      serverId: 'someone-else',
      flushIntervalMs: 3_600_000,
    });
    foreign.startRun(1);
    foreign.append(
      channelEvent('ADMIN_BROADCAST', { message: 'foreign' }, new Date()),
      null,
    );
    foreign.close();
    const own = path.join(rig.journalDir, ONE);
    fs.mkdirSync(own, { recursive: true });
    const [segment] = fs
      .readdirSync(path.join(rig.journalDir, 'someone-else'))
      .filter((name) => name.endsWith('.ndjson'));
    fs.copyFileSync(
      path.join(rig.journalDir, 'someone-else', segment),
      path.join(own, segment),
    );

    await startServer(rig, { id: 1, serverId: ONE });
    await until(() => rig.panel.caughtUp(ONE));

    expect(broadcasts(rig.panel, ONE)).toEqual([]);
    expect(
      fs.readdirSync(path.join(own, 'trash')).some((n) => n.endsWith(segment)),
    ).toBe(true);
  });
});

describe('caught_up', () => {
  it('is set only on a batch that closes the catch-up', async () => {
    rig = await createRig({ [ONE]: TOKEN });
    const first = await startServer(rig, { id: 1, serverId: ONE });
    await until(() => rig.panel.caughtUp(ONE));
    await first.stop();
    for (let i = 0; i < 2500; i += 1)
      first.write(broadcastLine(1, `line ${i}`));
    const sent = rig.panel.framesOf(ONE, 'batch').length;

    await startServer(rig, { id: 1, serverId: ONE });
    await until(
      () =>
        eventsOf(rig.panel, ONE, 'BRIDGE_BACKFILL').length === 2 &&
        rig.panel.caughtUp(ONE),
    );

    const batches = rig.panel.framesOf(ONE, 'batch').slice(sent);
    expect(batches.length).toBeGreaterThanOrEqual(3);
    let reachedBackfill = false;
    for (const batch of batches) {
      if (batch.events.some((e) => e.event_type === 'BRIDGE_BACKFILL')) {
        reachedBackfill = true;
      }
      if (batch.caught_up) expect(reachedBackfill).toBe(true);
    }
    expect(batches.some((batch) => batch.caught_up)).toBe(true);
    expect(batches[0].caught_up).toBe(false);
  });
});

describe('match id', () => {
  it('is restored from resume.json after a restart', async () => {
    rig = await createRig({ [ONE]: TOKEN });
    const first = await startServer(rig, { id: 1, serverId: ONE });
    await until(() => rig.panel.caughtUp(ONE));
    first.write(newGameLine(1));
    await until(() => eventsOf(rig.panel, ONE, 'NEW_GAME').length === 1);
    const [{ ctx }] = eventsOf(rig.panel, ONE, 'NEW_GAME');
    const matchId = ctx.match_id;
    expect(matchId).not.toBeNull();
    await first.stop();
    first.write(broadcastLine(5, 'while down'));

    await startServer(rig, { id: 1, serverId: ONE });
    await until(
      () => broadcasts(rig.panel, ONE).length === 1 && rig.panel.caughtUp(ONE),
    );

    const [missed] = eventsOf(rig.panel, ONE, 'ADMIN_BROADCAST');
    expect(missed.ctx).toMatchObject({ match_id: matchId, backfill: true });
    expect(getBridge(ONE)?.currentMatchId()).toBe(matchId);
    expect(eventsOf(rig.panel, ONE, 'BRIDGE_STARTED')[1].data.resumed).toBe(
      true,
    );
  });

  it.each([
    ['the same layer and a start within 30 s', 'Narva_AAS_v1', 610, true],
    ['a start 100 s apart', 'Narva_AAS_v1', 700, false],
    ['another layer', 'Fallujah_RAAS_v1', 600, false],
  ])(
    'with no resume point keeps the panel match for %s',
    async (_name, layer, playTime, kept) => {
      rig = await createRig({
        [ONE]: {
          token: TOKEN,
          activeMatch: {
            id: ACTIVE_MATCH,
            layer: 'Narva_AAS_v1',
            started_at: new Date(Date.now() - 600_000).toISOString(),
          },
        },
      });
      await startServer(rig, {
        id: 1,
        serverId: ONE,
        serverInfo: () => serverInfo(layer, playTime),
      });

      await until(() => getBridge(ONE)?.currentMatchId() != null);

      const current = getBridge(ONE)?.currentMatchId();
      if (kept) expect(current).toBe(ACTIVE_MATCH);
      else expect(current).not.toBe(ACTIVE_MATCH);
    },
  );
});

describe('graceful stop', () => {
  it('loses nothing and leaves nothing to catch up', async () => {
    rig = await createRig({ [ONE]: TOKEN });
    const first = await startServer(rig, {
      id: 1,
      serverId: ONE,
      flushIntervalMs: 3_600_000,
    });
    await until(() => {
      first.journal?.flush();
      return rig.panel.caughtUp(ONE);
    });
    const seen = observe(first, 'ADMIN_BROADCAST');
    first.write(broadcastLine(1, 'one') + broadcastLine(2, 'two'));
    await until(() => seen.length === 2);
    await first.stop();

    await startServer(rig, { id: 1, serverId: ONE });
    await until(
      () =>
        eventsOf(rig.panel, ONE, 'BRIDGE_BACKFILL').length === 2 &&
        rig.panel.caughtUp(ONE),
    );

    expect(broadcasts(rig.panel, ONE)).toEqual(['one', 'two']);
    const [, second] = eventsOf(rig.panel, ONE, 'BRIDGE_BACKFILL');
    expect(second.data).toMatchObject({ lines: 0, events: 0 });
    expect(eventsOf(rig.panel, ONE, 'BRIDGE_STARTED')[1].data.resumed).toBe(
      true,
    );
  });
});

describe('options', () => {
  it('does not start without a token', async () => {
    rig = await createRig({ [ONE]: TOKEN });

    await startServer(rig, { id: 1, serverId: ONE, token: '' });
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(getBridge(ONE)).toBeUndefined();
    expect(rig.panel.isConnected(ONE)).toBe(false);
    expect(fs.existsSync(path.join(rig.journalDir, ONE))).toBe(false);
  });
});
