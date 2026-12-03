import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BanEntry } from '../../plugins/panel-bridge/protocol';
import {
  broadcastLine,
  broadcasts,
  connectedLine,
  createRig,
  disposeRig,
  eventsOf,
  listPlayersReply,
  observe,
  playerIds,
  rotateLog,
  startServer,
  TOKEN,
  until,
  type Rig,
} from './harness';

vi.setConfig({ testTimeout: 20_000 });

const SERVER = '8f0d4c2e-1b7a-4c9e-a3d5-6e2f0b9c1a47';

let rig: Rig;

afterEach(async () => {
  await disposeRig(rig);
});

/** Text of every journal segment the server has on disk. */
function journalText(): string {
  const dir = path.join(rig.journalDir, SERVER);
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.ndjson'))
    .map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))
    .join('');
}

describe('a killed process', () => {
  it('reads the lines it lost and the ones written during the downtime exactly once', async () => {
    rig = await createRig({ [SERVER]: TOKEN });
    const first = await startServer(rig, {
      id: 1,
      serverId: SERVER,
      flushIntervalMs: 3_600_000,
    });
    await until(() => {
      first.journal?.flush();
      return rig.panel.caughtUp(SERVER);
    });
    const seenFirst = observe(first, 'ADMIN_BROADCAST');

    first.write(broadcastLine(1, 'a1') + broadcastLine(2, 'a2'));
    await until(() => seenFirst.length === 2);
    first.journal?.flush();
    await until(() => broadcasts(rig.panel, SERVER).length === 2);

    first.write(broadcastLine(3, 'a3') + broadcastLine(4, 'a4'));
    await until(() => seenFirst.length === 4);
    first.kill();
    expect(journalText()).toContain('"message":"a2"');
    expect(journalText()).not.toContain('"message":"a3"');

    first.write(broadcastLine(5, 'd1') + broadcastLine(6, 'd2'));
    rotateLog(first, '2026.03.01-12.00.30');
    first.write(broadcastLine(7, 'n1'));

    const seenSecond: unknown[] = [];
    const second = await startServer(rig, {
      id: 1,
      serverId: SERVER,
      beforeStart: (state) =>
        state.listener.on('ADMIN_BROADCAST', (data) => seenSecond.push(data)),
    });
    await until(
      () =>
        eventsOf(rig.panel, SERVER, 'BRIDGE_BACKFILL').length === 2 &&
        rig.panel.caughtUp(SERVER),
    );

    const lines = eventsOf(rig.panel, SERVER, 'ADMIN_BROADCAST');
    expect(lines.map((event) => event.data.message)).toEqual([
      'a1',
      'a2',
      'a3',
      'a4',
      'd1',
      'd2',
      'n1',
    ]);
    expect(lines.map((event) => event.ctx.backfill)).toEqual([
      false,
      false,
      true,
      true,
      true,
      true,
      true,
    ]);
    const [, backfill] = eventsOf(rig.panel, SERVER, 'BRIDGE_BACKFILL');
    expect(backfill.data).toMatchObject({ lines: 5, events: 5 });
    expect(eventsOf(rig.panel, SERVER, 'BRIDGE_STARTED')[1].data.resumed).toBe(
      true,
    );
    expect(seenSecond).toEqual([]);

    second.write(broadcastLine(8, 'live'));
    await until(() => broadcasts(rig.panel, SERVER).length === 8);
    expect(seenSecond).toHaveLength(1);
    const last = eventsOf(rig.panel, SERVER, 'ADMIN_BROADCAST').pop();
    expect(last?.ctx.backfill).toBe(false);
  });

  it('reports a rotated file that is gone as a gap', async () => {
    rig = await createRig({ [SERVER]: TOKEN });
    const first = await startServer(rig, { id: 1, serverId: SERVER });
    await until(() => rig.panel.caughtUp(SERVER));
    first.write(broadcastLine(1, 'before'));
    await until(() => broadcasts(rig.panel, SERVER).length === 1);
    await first.stop();

    fs.rmSync(rotateLog(first, '2026.03.01-12.00.30'));
    first.write(broadcastLine(2, 'after'));
    await startServer(rig, { id: 1, serverId: SERVER });
    await until(
      () =>
        eventsOf(rig.panel, SERVER, 'BRIDGE_BACKFILL').length === 2 &&
        rig.panel.caughtUp(SERVER),
    );

    const [, started] = eventsOf(rig.panel, SERVER, 'BRIDGE_STARTED');
    expect(started.data.resumed).toBe(false);
    expect(
      eventsOf(rig.panel, SERVER, 'BRIDGE_GAP').map((gap) => gap.data.reason),
    ).toContain('log_rotated_away');
    expect(broadcasts(rig.panel, SERVER)).toEqual(['before', 'after']);
  });
});

describe('a player banned while the server was down', () => {
  const ids = playerIds(7);
  const ban: BanEntry = {
    ban_id: 1,
    steam_id: ids.steam,
    eos_id: ids.eos,
    scope: 'server',
    expires_at: null,
    reason_code: null,
    kick_message: 'Banned for cheating',
  };

  it.each([
    ['as soon as it connects', false],
    ['after the catch-up', true],
  ])('is kicked once when the list arrives %s', async (_name, afterCatchUp) => {
    rig = await createRig({ [SERVER]: TOKEN });
    const first = await startServer(rig, { id: 1, serverId: SERVER });
    await until(() => rig.panel.caughtUp(SERVER));
    await first.stop();
    first.write(connectedLine(3, 7));

    const second = await startServer(rig, {
      id: 1,
      serverId: SERVER,
      listPlayers: listPlayersReply([7, 8]),
    });
    await until(() => rig.panel.framesOf(SERVER, 'hello').length === 2);
    if (afterCatchUp) await until(() => rig.panel.caughtUp(SERVER));
    rig.panel.sendBanList(SERVER, [ban]);

    const kicks = () =>
      second.commands.filter((line) => line.startsWith('AdminKick'));
    await until(() => kicks().length > 0);
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(kicks()).toEqual([`AdminKick ${ids.eos} Banned for cheating`]);
    await until(() =>
      eventsOf(rig.panel, SERVER, 'RCON_COMMAND_EXECUTED').some(
        (event) => event.ctx.by === 'plugin:panelBridge',
      ),
    );
  });
});
