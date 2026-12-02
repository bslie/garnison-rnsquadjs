import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BanEntry } from '../../plugins/panel-bridge/protocol';
import type { TPlugin } from '../../types';
import { makePlayer } from '../fakes';
import {
  broadcastLine,
  connectedLine,
  createRig,
  disposeRig,
  eventsOf,
  playerIds,
  roundEndedLine,
  startServer,
  TOKEN,
  until,
  type Rig,
  type ServerHandle,
} from './harness';
import type { MockPanel } from './mock-panel';

vi.setConfig({ testTimeout: 20_000 });

const SERVER = '8f0d4c2e-1b7a-4c9e-a3d5-6e2f0b9c1a47';

let rig: Rig;

afterEach(async () => {
  await disposeRig(rig);
});

const maintenance: TPlugin = {
  name: 'autoUpdateMods',
  enabled: true,
  options: {} as unknown as TPlugin['options'],
};

const initiator = { player_id: 12, display: 'Moderator' };
const one = playerIds(1);
const squadMate = makePlayer({
  name: 'Player1',
  eosID: one.eos,
  steamID: one.steam,
  teamID: '1',
  squadID: '2',
});

type Body = Parameters<MockPanel['command']>[1];

const player = { steam_id: one.steam, eos_id: one.eos };

const COMMANDS: [Body, string[]][] = [
  [
    { command: 'kick', args: { player, reason: 'Rules' }, initiator },
    [`AdminKick ${one.eos} Rules`],
  ],
  [
    { command: 'warn', args: { player, message: 'Stop it' }, initiator },
    [`AdminWarn ${one.eos} Stop it`],
  ],
  [
    {
      command: 'player_message',
      args: { player, message: 'Hello' },
      initiator,
    },
    [`AdminWarn ${one.eos} Hello`],
  ],
  [
    { command: 'broadcast', args: { message: 'Restart soon' }, initiator },
    ['AdminBroadcast Restart soon'],
  ],
  [
    {
      command: 'squad_message',
      args: { team_id: 1, squad_id: 2, message: 'Regroup' },
      initiator,
    },
    [`AdminWarn ${one.eos} Regroup`],
  ],
  [
    {
      command: 'change_map',
      args: { layer: 'Narva_AAS_v1' },
      initiator,
    },
    ['AdminChangeLayer Narva_AAS_v1'],
  ],
  [
    {
      command: 'set_next_map',
      args: { layer: 'Fallujah_RAAS_v1' },
      initiator,
    },
    ['AdminSetNextLayer Fallujah_RAAS_v1'],
  ],
  [{ command: 'end_match', args: {}, initiator }, ['AdminEndMatch']],
  [
    { command: 'team_change', args: { player }, initiator },
    [`AdminForceTeamChange ${one.eos}`],
  ],
  [
    { command: 'remove_from_squad', args: { player }, initiator },
    [`AdminRemovePlayerFromSquad ${one.eos}`],
  ],
  [
    {
      command: 'disband_squad',
      args: { team_id: 1, squad_id: 2 },
      initiator,
    },
    ['AdminDisbandSquad 1 2'],
  ],
  [{ command: 'restart_match', args: {}, initiator }, ['AdminRestartMatch']],
  [
    { command: 'reload_config', args: {}, initiator },
    ['AdminReloadServerConfig'],
  ],
];

/** Resolves once the server handled every frame the panel sent before. */
const settled = () =>
  rig.panel.command(SERVER, {
    command: 'reload_config',
    args: {},
    initiator,
  });

const admin = (server: ServerHandle) =>
  server.commands.filter((line) => line.startsWith('Admin'));

describe('panel commands', () => {
  it('runs every command of the closed list over RCON and answers each', async () => {
    rig = await createRig({ [SERVER]: TOKEN });
    const server = await startServer(rig, {
      id: 1,
      serverId: SERVER,
      players: [squadMate],
    });
    await until(() => rig.panel.caughtUp(SERVER));

    for (const [body, lines] of COMMANDS) {
      const before = admin(server).length;
      const result = await rig.panel.command(SERVER, body);
      expect(result, body.command).toMatchObject({ ok: true, error: null });
      expect(admin(server).slice(before), body.command).toEqual(lines);
    }

    await until(
      () =>
        eventsOf(rig.panel, SERVER, 'RCON_COMMAND_EXECUTED').length ===
        COMMANDS.length,
    );
    const logged = eventsOf(rig.panel, SERVER, 'RCON_COMMAND_EXECUTED');
    expect(logged.map((event) => event.ctx.by)).toEqual(
      COMMANDS.map(() => 'panel:Moderator'),
    );
    expect(logged.map((event) => event.data.command)).toEqual(
      COMMANDS.flatMap(([, lines]) => lines),
    );
  });

  it('answers with ok false and sends nothing for arguments that cannot form a command', async () => {
    rig = await createRig({ [SERVER]: TOKEN });
    const server = await startServer(rig, { id: 1, serverId: SERVER });
    await until(() => rig.panel.caughtUp(SERVER));

    const result = await rig.panel.command(SERVER, {
      command: 'kick',
      args: { player: { steam_id: null, eos_id: null }, reason: 'Rules' },
      initiator,
    });

    expect(result.ok).toBe(false);
    expect(admin(server)).toEqual([]);
  });
});

describe('bans', () => {
  const ban = (n: number, id = n): BanEntry => ({
    ban_id: id,
    steam_id: playerIds(n).steam,
    eos_id: playerIds(n).eos,
    scope: 'server',
    expires_at: null,
    reason_code: null,
    kick_message: 'Banned for cheating',
  });
  const kicks = (server: ServerHandle) =>
    server.commands.filter((line) => line.startsWith('AdminKick'));

  it('kicks an online player at once when a ban arrives (first contour)', async () => {
    rig = await createRig({ [SERVER]: TOKEN });
    const online = playerIds(2);
    const server = await startServer(rig, {
      id: 1,
      serverId: SERVER,
      players: [
        makePlayer({ eosID: online.eos, steamID: online.steam, name: 'Two' }),
      ],
    });
    await until(() => rig.panel.caughtUp(SERVER));

    rig.panel.sendBanChange(SERVER, { op: 'upsert', ban: ban(2) });

    await until(() => kicks(server).length === 1);
    expect(kicks(server)).toEqual([
      `AdminKick ${online.eos} Banned for cheating`,
    ]);
  });

  it('kicks a banned player who joins and lets one through after the ban is lifted (second contour)', async () => {
    rig = await createRig({ [SERVER]: TOKEN });
    const server = await startServer(rig, { id: 1, serverId: SERVER });
    await until(() => rig.panel.caughtUp(SERVER));
    rig.panel.sendBanList(SERVER, [ban(3)]);
    await settled();

    server.write(connectedLine(1, 3));
    await until(() => kicks(server).length === 1);
    expect(kicks(server)).toEqual([
      `AdminKick ${playerIds(3).eos} Banned for cheating`,
    ]);

    rig.panel.sendBanChange(SERVER, { op: 'remove', ban_id: 3 });
    await settled();
    server.write(connectedLine(2, 3));
    await until(
      () => eventsOf(rig.panel, SERVER, 'PLAYER_CONNECTED').length === 2,
    );
    expect(kicks(server)).toHaveLength(1);
  });
});

describe('maintenance', () => {
  const plan = (
    mode: 'now' | 'round_end',
    over: { plan_id?: string; broadcast_message?: string | null } = {},
  ) => ({
    plan_id: 'plan-1',
    reasons: ['mods' as const],
    mode,
    force_at: '2026-03-02T00:30:00.000Z',
    broadcast_message: null,
    ...over,
  });
  const ready = () => rig.panel.framesOf(SERVER, 'maintenance_ready');

  it('reports a round_end plan ready only after ROUND_ENDED', async () => {
    rig = await createRig({ [SERVER]: TOKEN });
    const server = await startServer(rig, {
      id: 1,
      serverId: SERVER,
      plugins: [maintenance],
    });
    await until(() => rig.panel.caughtUp(SERVER));

    rig.panel.sendMaintenancePlan(SERVER, plan('round_end'));
    await settled();
    expect(ready()).toEqual([]);

    server.write(roundEndedLine(1));
    await until(() => ready().length === 1);
    expect(ready()[0]).toMatchObject({ plan_id: 'plan-1' });
  });

  it('reports a plan for now at once and forgets a cancelled one', async () => {
    rig = await createRig({ [SERVER]: TOKEN });
    const server = await startServer(rig, {
      id: 1,
      serverId: SERVER,
      plugins: [maintenance],
    });
    await until(() => rig.panel.caughtUp(SERVER));

    rig.panel.sendMaintenancePlan(SERVER, plan('now', { plan_id: 'now-1' }));
    await until(() => ready().length === 1);
    rig.panel.sendMaintenancePlan(SERVER, plan('round_end', { plan_id: 'x' }));
    rig.panel.sendMaintenanceCancel(SERVER, 'x');
    await settled();
    server.write(roundEndedLine(2));
    await until(() => eventsOf(rig.panel, SERVER, 'ROUND_ENDED').length === 1);

    expect(ready().map((frame) => frame.plan_id)).toEqual(['now-1']);
  });

  it('attributes a plugin broadcast and the game event it causes to the plugin', async () => {
    rig = await createRig({ [SERVER]: TOKEN });
    const server = await startServer(rig, {
      id: 1,
      serverId: SERVER,
      plugins: [maintenance],
    });
    await until(() => rig.panel.caughtUp(SERVER));

    rig.panel.sendMaintenancePlan(
      SERVER,
      plan('round_end', { broadcast_message: 'Restart after the round' }),
    );
    await until(() =>
      server.commands.includes('AdminBroadcast Restart after the round'),
    );
    server.write(broadcastLine(1, 'Restart after the round'));

    await until(
      () => eventsOf(rig.panel, SERVER, 'ADMIN_BROADCAST').length === 1,
    );
    const [executed] = eventsOf(rig.panel, SERVER, 'RCON_COMMAND_EXECUTED');
    expect(executed.ctx.by).toBe('plugin:autoUpdateMods');
    expect(executed.data).toMatchObject({
      command: 'AdminBroadcast Restart after the round',
      ok: true,
    });
    const [broadcast] = eventsOf(rig.panel, SERVER, 'ADMIN_BROADCAST');
    expect(broadcast.ctx.by).toBe('plugin:autoUpdateMods');
  });
});
