import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TServerInfo } from 'squad-rcon';
import { vi } from 'vitest';
import { EVENTS } from '../../constants';
import { initEvents } from '../../core/events/events';
import { getPluginManager, initPlugins } from '../../plugins';
import { pluginCommandSink } from '../../plugins/panel-bridge';
import { BridgeClient } from '../../plugins/panel-bridge/client';
import { Journal } from '../../plugins/panel-bridge/journal';
import type { BridgeEvent } from '../../plugins/panel-bridge/protocol';
import { serversState } from '../../serversState';
import type { TPlayer, TPlugin, TState } from '../../types';
import { createFakeState, type FakeStateOptions } from '../fakes';
import { MockPanel, type MockServer } from './mock-panel';

export const TOKEN = 'bridge-token';

/** Everything a test needs around the servers it starts. */
export type Rig = {
  root: string;
  journalDir: string;
  socketPath: string;
  panel: MockPanel;
  started: ServerHandle[];
  openedJournals: () => Journal[];
  startedClients: () => BridgeClient[];
};

/** What {@link startServer} is told about one server. */
export type ServerSpec = {
  id: number;
  serverId: string;
  /** Journal flush period; an hour keeps the journal from flushing on its own. */
  flushIntervalMs?: number;
  players?: TPlayer[];
  /** Answer to `ListPlayers`. */
  listPlayers?: string;
  serverInfo?: () => TServerInfo;
  /** Other plugins to enable next to panelBridge. */
  plugins?: TPlugin[];
  /** Token the plugin presents; the panel's by default. */
  token?: string;
  fake?: Partial<FakeStateOptions>;
  /** Called with the state before any plugin starts, to attach listeners. */
  beforeStart?: (state: TState) => void;
};

/** A server the harness started. */
export type ServerHandle = {
  id: number;
  serverId: string;
  state: TState;
  /** RCON lines the server received, in order. */
  commands: string[];
  logPath: string;
  logDir: string;
  /** Failures of listeners of the core emitters, with the event name. */
  listenerErrors: { event: string | symbol; error: unknown }[];
  /** The journal and the client this start created. */
  journal: Journal | undefined;
  client: BridgeClient | undefined;
  /** Appends text to `SquadGame.log`. */
  write(text: string): void;
  /** Stops the server the way a shutdown does. */
  stop(): Promise<void>;
  /**
   * Abandons the server like a killed process: its connection drops and its
   * journal never flushes again, so nothing it still holds is persisted.
   */
  kill(): void;
};

/** Creates the temp directory, the mock panel and the spies that find clients and journals. */
export async function createRig(
  servers: Record<string, string | MockServer>,
): Promise<Rig> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rnsq-'));
  const socketPath = path.join(root, 'bridge.sock');
  const panel = await MockPanel.start({
    socketPath,
    servers: Object.fromEntries(
      Object.entries(servers).map(([id, server]) => [
        id,
        typeof server === 'string' ? { token: server } : server,
      ]),
    ),
  });
  const opened = vi.spyOn(Journal, 'open');
  const started = vi.spyOn(BridgeClient.prototype, 'start');
  return {
    root,
    journalDir: path.join(root, 'journal'),
    socketPath,
    panel,
    started: [],
    openedJournals: () => opened.mock.results.map((result) => result.value),
    startedClients: () => started.mock.contexts as BridgeClient[],
  };
}

/** Stops every server still running and removes the temp directory. */
export async function disposeRig(rig: Rig): Promise<void> {
  for (const server of rig.started) await server.stop();
  await rig.panel.close();
  fs.rmSync(rig.root, { recursive: true, force: true });
}

/**
 * Starts the plugins of one server through `initPlugins`, on a fake state
 * whose emitters are the core's own, so a failing listener is isolated the way
 * it is in production.
 */
export async function startServer(
  rig: Rig,
  spec: ServerSpec,
): Promise<ServerHandle> {
  const logDir = path.join(rig.root, `slot-${spec.id}`, 'saved', 'Logs');
  const logPath = path.join(logDir, 'SquadGame.log');
  fs.mkdirSync(logDir, { recursive: true });
  if (!fs.existsSync(logPath)) fs.writeFileSync(logPath, '');

  const bridge: TPlugin = {
    name: 'panelBridge',
    enabled: true,
    options: {
      socketPath: rig.socketPath,
      token: spec.token ?? TOKEN,
      journalDir: rig.journalDir,
      flushIntervalMs: spec.flushIntervalMs ?? 20,
    } as unknown as TPlugin['options'],
  };
  const { state, commands } = createFakeState({
    ...spec.fake,
    id: spec.id,
    serverId: spec.serverId,
    slot: String(spec.id),
    logDir,
    players: spec.players,
    plugins: [bridge, ...(spec.plugins ?? [])],
    respond: (command) => {
      if (command === EVENTS.SHOW_SERVER_INFO && spec.serverInfo) {
        const info = spec.serverInfo();
        queueMicrotask(() => state.coreListener.emit(command, info));
        return '';
      }
      return command === EVENTS.LIST_PLAYERS ? (spec.listPlayers ?? '') : '';
    },
  });

  const listenerErrors: ServerHandle['listenerErrors'] = [];
  const { coreEmitter, localEmitter } = initEvents({
    rconEmitter: state.rcon.rconEmitter,
    logsEmitter: state.logs.logsEmitter,
    onListenerError: (event, error) => listenerErrors.push({ event, error }),
  });
  for (const event of Object.values(EVENTS)) {
    coreEmitter.on(event, (data) => localEmitter.emit(event, data));
  }
  Object.assign(state, { coreListener: coreEmitter, listener: localEmitter });
  serversState[spec.id] = state;
  spec.beforeStart?.(state);

  const journals = rig.openedJournals().length;
  const clients = rig.startedClients().length;
  await initPlugins(spec.id, pluginCommandSink(spec.serverId));

  const handle: ServerHandle = {
    id: spec.id,
    serverId: spec.serverId,
    state,
    commands,
    logPath,
    logDir,
    listenerErrors,
    journal: rig.openedJournals()[journals],
    client: rig.startedClients()[clients],
    write: (text) => fs.appendFileSync(logPath, text),
    stop: async () => {
      await getPluginManager(spec.id)?.destroyAll();
      delete serversState[spec.id];
    },
    kill: () => {
      handle.client?.stop();
    },
  };
  rig.started.push(handle);
  return handle;
}

/** Polls `predicate` until it holds; rejects after `timeoutMs`. */
export async function until(
  predicate: () => boolean,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`condition not met within ${timeoutMs} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Listens as a plugin would and collects what the listener received. */
export function observe<T = unknown>(server: ServerHandle, event: string): T[] {
  const seen: T[] = [];
  server.state.listener.on(event, (data: T) => seen.push(data));
  return seen;
}

/** Events of one type that the panel stored for the server. */
export function eventsOf<T extends BridgeEvent['event_type']>(
  panel: MockPanel,
  serverId: string,
  type: T,
): Extract<BridgeEvent, { event_type: T }>[] {
  return panel
    .events(serverId)
    .filter(
      (event): event is Extract<BridgeEvent, { event_type: T }> =>
        event.event_type === type,
    );
}

/** The messages of the `ADMIN_BROADCAST` events the panel stored, in order. */
export function broadcasts(panel: MockPanel, serverId: string): string[] {
  return eventsOf(panel, serverId, 'ADMIN_BROADCAST').map(
    (event) => event.data.message,
  );
}

/** A log timestamp whose seconds are `second`, so line order is visible. */
export function stamp(second: number): string {
  return `[2026.03.01-12.00.${String(second).padStart(2, '0')}:000][  0]`;
}

/** A line that becomes an `ADMIN_BROADCAST` event carrying `message`. */
export function broadcastLine(second: number, message: string): string {
  return `${stamp(second)}LogSquad: ADMIN COMMAND: Message broadcasted <${message}> from RCON\n`;
}

/** EOS and Steam ids of the test player `n`. */
export function playerIds(n: number): { eos: string; steam: string } {
  return {
    eos: `0002aaaabbbbccccddddeeeeffff000${n}`,
    steam: `7656119800000000${n}`,
  };
}

/** A line that becomes a `PLAYER_CONNECTED` event of test player `n`. */
export function connectedLine(second: number, n: number): string {
  const { eos, steam } = playerIds(n);
  return (
    `${stamp(second)}LogSquad: PostLogin: NewPlayer: BP_PlayerController_C ` +
    `/Game/Maps/Narva.Narva:PersistentLevel.BP_PlayerController_C_${n} (IP: 10.0.0.${n} | ` +
    `Online IDs: EOS: ${eos} steam: ${steam})\n`
  );
}

/** A line that becomes `NEW_GAME`. */
export function newGameLine(second: number): string {
  return `${stamp(second)}LogWorld: Bringing World /Game/Maps/Narva/Gameplay_Layers/Narva_AAS_v1.Narva_AAS_v1\n`;
}

/** A line that becomes `ROUND_ENDED`. */
export function roundEndedLine(second: number): string {
  return `${stamp(second)}LogGameState: Match State Changed from InProgress to WaitingPostMatch\n`;
}

/** An `ListPlayers` reply with one online player per entry. */
export function listPlayersReply(players: number[]): string {
  const rows = players.map((n) => {
    const { eos, steam } = playerIds(n);
    return `ID: ${n} | Online IDs: EOS: ${eos} steam: ${steam} | Name: Player${n} | Team ID: 1 | Squad ID: N/A | Is Leader: False | Role: USA_Rifleman_01`;
  });
  return [
    '----- Active Players -----',
    ...rows,
    '----- Recently Disconnected Players [Max of 15] -----',
  ].join('\n');
}

/**
 * Moves `SquadGame.log` aside as Squad does on a restart and starts an empty
 * one; returns the rotated file.
 */
export function rotateLog(server: ServerHandle, name: string): string {
  const rotated = path.join(server.logDir, `SquadGame-backup-${name}.log`);
  fs.renameSync(server.logPath, rotated);
  fs.writeFileSync(server.logPath, '');
  return rotated;
}
