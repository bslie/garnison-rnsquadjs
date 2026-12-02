import { describe, expect, it, vi } from 'vitest';
import { makePlayer } from '../../test/fakes';
import type { TPlayer } from '../../types';
import { CommandsLog } from './commands-log';
import { attachCommands, runCommand, type InboundDeps } from './inbound';
import type { PendingEvent } from './journal';
import type { Command } from './protocol';

const EOS = '0123456789abcdef0123456789abcdef';
const STEAM = '76561190000000001';

const INITIATOR = { player_id: 12, display: 'Moderator' };

function frame(body: Record<string, unknown>): Command {
  return { request_id: 'req-1', initiator: INITIATOR, ...body } as Command;
}

function setup(players: TPlayer[] = []) {
  const sent: string[] = [];
  const emitted: PendingEvent[] = [];
  const execute = vi.fn((line: string) => {
    sent.push(line);
    return Promise.resolve(`ok: ${line}`);
  });
  const deps: InboundDeps = {
    execute,
    players: () => players,
    log: new CommandsLog({ emit: (event) => emitted.push(event) }),
  };
  return { deps, sent, emitted, execute };
}

const squadPlayers = (): TPlayer[] => [
  makePlayer({
    eosID: EOS,
    steamID: STEAM,
    teamID: '1',
    squadID: '2',
    name: 'Alpha',
  }),
  makePlayer({
    eosID: 'ffffffffffffffffffffffffffffffff',
    steamID: '76561190000000002',
    teamID: '1',
    squadID: '2',
    name: 'Bravo',
  }),
  makePlayer({
    eosID: '11111111111111111111111111111111',
    steamID: '76561190000000003',
    teamID: '1',
    squadID: '3',
    name: 'Charlie',
  }),
];

describe('runCommand RCON mapping', () => {
  it.each<[string, Record<string, unknown>, string]>([
    [
      'kick by EOS id',
      {
        command: 'kick',
        args: { player: { steam_id: STEAM, eos_id: EOS }, reason: 'Rules' },
      },
      `AdminKick ${EOS} Rules`,
    ],
    [
      'kick by Steam id when there is no EOS id',
      {
        command: 'kick',
        args: { player: { steam_id: STEAM, eos_id: null }, reason: 'Rules' },
      },
      `AdminKick ${STEAM} Rules`,
    ],
    [
      'warn',
      {
        command: 'warn',
        args: { player: { steam_id: STEAM, eos_id: null }, message: 'Stop it' },
      },
      `AdminWarn ${STEAM} Stop it`,
    ],
    [
      'player_message uses AdminWarn',
      {
        command: 'player_message',
        args: { player: { steam_id: null, eos_id: EOS }, message: 'Hi there' },
      },
      `AdminWarn ${EOS} Hi there`,
    ],
    [
      'broadcast',
      { command: 'broadcast', args: { message: 'Restart in 5' } },
      'AdminBroadcast Restart in 5',
    ],
    [
      'team change',
      {
        command: 'team_change',
        args: { player: { steam_id: STEAM, eos_id: null } },
      },
      `AdminForceTeamChange ${STEAM}`,
    ],
    [
      'remove from squad',
      {
        command: 'remove_from_squad',
        args: { player: { steam_id: null, eos_id: EOS } },
      },
      `AdminRemovePlayerFromSquad ${EOS}`,
    ],
    [
      'disband squad',
      { command: 'disband_squad', args: { team_id: 1, squad_id: 2 } },
      'AdminDisbandSquad 1 2',
    ],
    [
      'change map',
      { command: 'change_map', args: { layer: 'Narva_AAS_v1' } },
      'AdminChangeLayer Narva_AAS_v1',
    ],
    [
      'set next map',
      { command: 'set_next_map', args: { layer: 'Fallujah_RAAS_v1' } },
      'AdminSetNextLayer Fallujah_RAAS_v1',
    ],
    ['end match', { command: 'end_match', args: {} }, 'AdminEndMatch'],
    [
      'restart match',
      { command: 'restart_match', args: {} },
      'AdminRestartMatch',
    ],
    [
      'reload config',
      { command: 'reload_config', args: {} },
      'AdminReloadServerConfig',
    ],
  ])('%s sends the exact RCON line', async (_name, body, line) => {
    const { deps, sent } = setup();

    const result = await runCommand(frame(body), deps);

    expect(sent).toEqual([line]);
    expect(result).toEqual({
      request_id: 'req-1',
      ok: true,
      response: `ok: ${line}`,
      error: null,
    });
  });

  it('warns every member of the squad by EOS id', async () => {
    const { deps, sent } = setup(squadPlayers());

    const result = await runCommand(
      frame({
        command: 'squad_message',
        args: { team_id: 1, squad_id: 2, message: 'Regroup' },
      }),
      deps,
    );

    expect(sent).toEqual([
      `AdminWarn ${EOS} Regroup`,
      'AdminWarn ffffffffffffffffffffffffffffffff Regroup',
    ]);
    expect(result.ok).toBe(true);
  });

  it('fails a squad message to an empty squad without sending anything', async () => {
    const { deps, sent } = setup(squadPlayers());

    const result = await runCommand(
      frame({
        command: 'squad_message',
        args: { team_id: 2, squad_id: 9, message: 'Hi' },
      }),
      deps,
    );

    expect(sent).toEqual([]);
    expect(result).toMatchObject({ ok: false, response: null });
  });
});

describe('runCommand results and failures', () => {
  it('returns ok false with the RCON error and stops at the failing line', async () => {
    const { deps, sent, execute } = setup(squadPlayers());
    execute.mockImplementationOnce(() =>
      Promise.reject(new Error('RCON closed')),
    );

    const result = await runCommand(
      frame({
        command: 'squad_message',
        args: { team_id: 1, squad_id: 2, message: 'Hi' },
      }),
      deps,
    );

    expect(execute).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([]);
    expect(result).toEqual({
      request_id: 'req-1',
      ok: false,
      response: null,
      error: 'RCON closed',
    });
  });

  it.each<[string, Record<string, unknown>, string]>([
    [
      'a kick without a player id',
      {
        command: 'kick',
        args: { player: { steam_id: null, eos_id: null }, reason: 'x' },
      },
      'player has no EOS or Steam id',
    ],
    [
      'a malformed EOS id',
      {
        command: 'team_change',
        args: { player: { steam_id: null, eos_id: 'not-hex' } },
      },
      'invalid eos_id',
    ],
    [
      'a non-numeric Steam id',
      {
        command: 'warn',
        args: { player: { steam_id: 'abc', eos_id: null }, message: 'x' },
      },
      'invalid steam_id',
    ],
    [
      'an empty reason',
      {
        command: 'kick',
        args: { player: { steam_id: STEAM, eos_id: null }, reason: '  ' },
      },
      'reason must be a non-empty single line',
    ],
    [
      'a line break in a message',
      { command: 'broadcast', args: { message: 'one\nAdminEndMatch' } },
      'message must be a non-empty single line',
    ],
    [
      'a layer with spaces',
      { command: 'change_map', args: { layer: 'Narva AAS' } },
      'layer must be a single word',
    ],
    [
      'a negative squad index',
      { command: 'disband_squad', args: { team_id: 1, squad_id: -1 } },
      'squad_id must be a non-negative integer',
    ],
    [
      'a fractional team index',
      { command: 'disband_squad', args: { team_id: 1.5, squad_id: 1 } },
      'team_id must be a non-negative integer',
    ],
    [
      'an unknown command',
      { command: 'shutdown', args: {} },
      'unknown command: shutdown',
    ],
  ])('rejects %s without an RCON call', async (_name, body, error) => {
    const { deps, execute, emitted } = setup();

    const result = await runCommand(frame(body), deps);

    expect(execute).not.toHaveBeenCalled();
    expect(emitted).toEqual([]);
    expect(result).toEqual({
      request_id: 'req-1',
      ok: false,
      response: null,
      error,
    });
  });

  it('logs each RCON line it sends under the panel initiator', async () => {
    const { deps, emitted } = setup();

    await runCommand(frame({ command: 'end_match', args: {} }), deps);

    expect(emitted).toHaveLength(1);
    expect(emitted[0].event_type).toBe('RCON_COMMAND_EXECUTED');
    expect(emitted[0].data).toEqual({ command: 'AdminEndMatch', ok: true });
    expect(emitted[0].ctx.by).toBe('panel:Moderator');
  });
});

describe('attachCommands', () => {
  it('answers each command frame with a command_result on the connection', async () => {
    const { deps } = setup();
    let handler: ((command: Command) => void) | undefined;
    const send = vi.fn(() => true);
    const client = {
      on: vi.fn((_event: 'command', fn: (command: Command) => void) => {
        handler = fn;
        return () => undefined;
      }),
      send,
    };

    attachCommands(client as never, deps);
    handler?.(frame({ command: 'end_match', args: {} }));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));

    expect(send).toHaveBeenCalledWith({
      type: 'command_result',
      request_id: 'req-1',
      ok: true,
      response: 'ok: AdminEndMatch',
      error: null,
    });
  });
});
