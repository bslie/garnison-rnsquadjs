import type { TExecute, TPlayer } from '../../types';
import type { BridgeClient } from './client';
import type { CommandsLog } from './commands-log';
import type { Command, CommandResult, PlayerRef } from './protocol';

export type InboundDeps = {
  execute: TExecute;
  /** Players of the server; `undefined` before the first state update. */
  players: () => TPlayer[] | undefined;
  log: CommandsLog;
};

/** A command the panel sent that cannot be turned into RCON; nothing is sent. */
class InvalidCommand extends Error {}

const SINGLE_LINE = /^[^\r\n\0]+$/;
const EOS_ID = /^[0-9a-f]{32}$/i;
const STEAM_ID = /^\d+$/;

const text = (value: string, field: string): string => {
  if (value.trim() === '' || !SINGLE_LINE.test(value)) {
    throw new InvalidCommand(`${field} must be a non-empty single line`);
  }
  return value;
};

const layer = (value: string): string => {
  if (!/^\S+$/.test(value) || !SINGLE_LINE.test(value)) {
    throw new InvalidCommand('layer must be a single word');
  }
  return value;
};

const index = (value: number, field: string): string => {
  if (!Number.isInteger(value) || value < 0) {
    throw new InvalidCommand(`${field} must be a non-negative integer`);
  }
  return String(value);
};

/** The EOS ID when present, otherwise the SteamID64. */
const playerId = (ref: PlayerRef): string => {
  if (ref.eos_id) {
    if (!EOS_ID.test(ref.eos_id)) throw new InvalidCommand('invalid eos_id');
    return ref.eos_id;
  }
  if (ref.steam_id) {
    if (!STEAM_ID.test(ref.steam_id)) {
      throw new InvalidCommand('invalid steam_id');
    }
    return ref.steam_id;
  }
  throw new InvalidCommand('player has no EOS or Steam id');
};

/**
 * RCON lines for a panel command, in order. Throws {@link InvalidCommand} on
 * arguments that would not form a valid command line.
 */
const plan = (
  frame: Command,
  players: () => TPlayer[] | undefined,
): string[] => {
  switch (frame.command) {
    case 'kick':
      return [
        `AdminKick ${playerId(frame.args.player)} ${text(frame.args.reason, 'reason')}`,
      ];
    case 'warn':
    case 'player_message':
      return [
        `AdminWarn ${playerId(frame.args.player)} ${text(frame.args.message, 'message')}`,
      ];
    case 'broadcast':
      return [`AdminBroadcast ${text(frame.args.message, 'message')}`];
    case 'squad_message': {
      const team = index(frame.args.team_id, 'team_id');
      const squad = index(frame.args.squad_id, 'squad_id');
      const message = text(frame.args.message, 'message');
      const members = (players() ?? []).filter(
        (p) => p.teamID === team && p.squadID === squad,
      );
      if (members.length === 0) {
        throw new InvalidCommand('the squad has no players');
      }
      return members.map((p) => `AdminWarn ${p.eosID || p.steamID} ${message}`);
    }
    case 'change_map':
      return [`AdminChangeLayer ${layer(frame.args.layer)}`];
    case 'set_next_map':
      return [`AdminSetNextLayer ${layer(frame.args.layer)}`];
    case 'end_match':
      return ['AdminEndMatch'];
    case 'team_change':
      return [`AdminForceTeamChange ${playerId(frame.args.player)}`];
    case 'remove_from_squad':
      return [`AdminRemovePlayerFromSquad ${playerId(frame.args.player)}`];
    case 'disband_squad':
      return [
        `AdminDisbandSquad ${index(frame.args.team_id, 'team_id')} ${index(frame.args.squad_id, 'squad_id')}`,
      ];
    case 'restart_match':
      return ['AdminRestartMatch'];
    case 'reload_config':
      return ['AdminReloadServerConfig'];
    default:
      throw new InvalidCommand(
        `unknown command: ${String((frame as { command: unknown }).command)}`,
      );
  }
};

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Carries out a panel command over RCON and builds its `command_result`.
 * Arguments are checked before anything is sent; the first failing RCON line
 * ends the command.
 */
export async function runCommand(
  frame: Command,
  deps: InboundDeps,
): Promise<CommandResult> {
  const display = frame.initiator.display;
  let lines: string[];
  try {
    lines = plan(frame, deps.players);
  } catch (error) {
    if (!(error instanceof InvalidCommand)) throw error;
    return {
      request_id: frame.request_id,
      ok: false,
      response: null,
      error: error.message,
    };
  }

  const responses: string[] = [];
  for (const line of lines) {
    try {
      const response = await deps.execute(line);
      deps.log.reportPanel(line, { ok: true }, display);
      responses.push(response);
    } catch (error) {
      const message = errorText(error);
      deps.log.reportPanel(line, { ok: false, error: message }, display);
      return {
        request_id: frame.request_id,
        ok: false,
        response: null,
        error: message,
      };
    }
  }
  return {
    request_id: frame.request_id,
    ok: true,
    response: responses.join('\n'),
    error: null,
  };
}

/** Answers every `command` frame of the connection with a `command_result`. */
export function attachCommands(
  client: Pick<BridgeClient, 'on' | 'send'>,
  deps: InboundDeps,
): () => void {
  return client.on('command', (frame) => {
    void runCommand(frame, deps).then((result) =>
      client.send({ type: 'command_result', ...result }),
    );
  });
}
