import path from 'node:path';
import { z } from 'zod';
import { EVENTS } from '../../constants';
import type { ExecuteSink } from '../../core/execute-hook';
import { definePlugin } from '../../core/plugin';
import { getServersState } from '../../serversState';
import { createBridgeApi, registerBridge } from './api';
import { attachBans } from './bans';
import { BridgeClient } from './client';
import { CommandsLog } from './commands-log';
import { DestructionDeriver } from './derive';
import {
  Roster,
  RoundResults,
  toPendingEvents,
  type EnrichEnv,
} from './enrich';
import { attachCommands } from './inbound';
import { Journal, type PendingEvent } from './journal';
import { LogResume } from './log-resume';
import { MatchTracker } from './match-tracker';
import type { HelloOk } from './protocol';
import { createSnapshots } from './snapshots';
import { StateSyncQueue } from './state-sync';

const DEFAULT_SOCKET_PATH = '/srv/squad/run/bridge/bridge.sock';
const DEFAULT_JOURNAL_DIR = '/srv/squad/rnsquadjs/journal';

/**
 * RCON events the bridge journals itself. Log events are journaled by the log
 * reader, and the core's own team, squad, role and admin updates reach the
 * journal through the snapshots, so none of those may be taken from here.
 */
const RCON_EVENTS: readonly string[] = [
  EVENTS.CHAT_MESSAGE,
  EVENTS.PLAYER_WARNED,
  EVENTS.PLAYER_KICKED,
  EVENTS.PLAYER_BANNED,
  EVENTS.POSSESSED_ADMIN_CAMERA,
  EVENTS.UNPOSSESSED_ADMIN_CAMERA,
];

const commandLogs = new Map<string, CommandsLog>();

/**
 * The sink for `initPlugins`: records every RCON command a plugin of the
 * server sends. It does nothing while the server has no running bridge.
 */
export const pluginCommandSink =
  (serverId: string): ExecuteSink =>
  (report) =>
    commandLogs.get(serverId)?.reportPlugin(report);

const describeError = (error: unknown): string =>
  error instanceof Error ? (error.stack ?? error.message) : String(error);

export default definePlugin({
  name: 'panelBridge',
  description:
    'Sends the server events to the panel over its local socket and runs the panel commands.',
  optionsSchema: z.object({
    socketPath: z.string().min(1).default(DEFAULT_SOCKET_PATH),
    token: z.string().min(1),
    journalDir: z.string().min(1).default(DEFAULT_JOURNAL_DIR),
    maxBytesPerSecond: z.coerce.number().int().positive().optional(),
    flushIntervalMs: z.coerce.number().int().positive().default(200),
  }),
  setup({ state, options, logger, registerDisposable }) {
    const { serverId } = state;
    const journal = Journal.open({
      dir: options.journalDir,
      serverId,
      flushIntervalMs: options.flushIntervalMs,
      onFlushError: (error) =>
        logger.error(`panel bridge: journal flush failed: ${String(error)}`),
    });
    const matches = new MatchTracker();
    const roster = new Roster();
    const rounds = new RoundResults();
    const destruction = new DestructionDeriver();
    const env = (): EnrichEnv => ({
      matches,
      roster,
      rounds,
      backfill: false,
      now: new Date(),
    });

    /** Journals events; before the first run is chosen there is nowhere to put them. */
    const record = (events: readonly PendingEvent[]): void => {
      if (journal.localRun === null) return;
      try {
        for (const event of events) journal.append(event, null);
      } catch (error) {
        logger.error(`panel bridge: cannot journal: ${describeError(error)}`);
      }
    };

    roster.replace(state.players ?? []);
    const snapshots = createSnapshots({
      coreListener: state.coreListener,
      execute: state.execute,
      env,
      emit: record,
      initial: {
        players: state.players,
        squads: state.squads,
        serverInfo: state.serverInfo,
        admins: state.admins,
      },
    });

    const commands = new CommandsLog({ emit: (event) => record([event]) });
    commandLogs.set(serverId, commands);

    const client = new BridgeClient({
      socketPath: options.socketPath,
      serverId,
      token: options.token,
      journal,
      logger,
      maxBytesPerSecond: options.maxBytesPerSecond,
    });
    const queue = new StateSyncQueue({
      send: (frame) => client.send(frame),
      logger,
    });
    const unregisterBridge = registerBridge(
      serverId,
      createBridgeApi({ client, queue, matches }),
    );
    registerDisposable(() => {
      unregisterBridge();
      if (commandLogs.get(serverId) === commands) commandLogs.delete(serverId);
    });

    const bans = attachBans(client, state.coreListener, {
      execute: state.execute,
      players: () => state.players,
      logger,
    });
    // The panel's own commands are logged as the panel's, so they must not go
    // through the per-plugin execute that would log them a second time.
    const detachCommands = attachCommands(client, {
      execute: getServersState(state.id).execute,
      players: () => state.players,
      log: commands,
    });

    let caughtUp = false;
    let banListed = false;
    const checkBans = () => {
      if (caughtUp && banListed) void bans.checkOnline();
    };
    const offBanList = client.on('ban_list', () => {
      banListed = true;
      checkBans();
    });
    const offRemoved = client.on('removed', (message) =>
      logger.error(`panel bridge: the panel removed this server: ${message}`),
    );

    const logResume = new LogResume({
      logFilePath: path.join(state.logDir, 'SquadGame.log'),
      journal,
      matches,
      roster,
      rounds,
      deriver: {
        apply: (events) =>
          destruction.apply(events).map((event) => commands.attribute(event)),
      },
      emitter: state.logs.logsEmitter,
      client,
      onCaughtUp: () => {
        if (state.players) roster.replace(state.players);
        snapshots.keyframe();
        caughtUp = true;
        checkBans();
      },
      onError: (error) =>
        logger.error(`panel bridge: log reader: ${describeError(error)}`),
    });

    const offRcon = RCON_EVENTS.map((event) => {
      const onEvent = (data: unknown) => {
        try {
          record(
            toPendingEvents({ event, data }, env()).map((item) =>
              commands.attribute(item),
            ),
          );
        } catch (error) {
          logger.error(
            `panel bridge: cannot map ${event}: ${describeError(error)}`,
          );
        }
      };
      state.rcon.rconEmitter.on(event, onEvent);
      return () => state.rcon.rconEmitter.off(event, onEvent);
    });

    let reading: Promise<void> | null = null;
    let adoptPending = false;
    let matchAtStart: string | null = null;

    /**
     * Starts the log reader. With no journal there is no run to write to, so
     * the first start waits for `hello_ok` to name one.
     */
    const startReading = () => {
      reading = logResume
        .start()
        .catch((error: unknown) =>
          logger.error(`panel bridge: log reader: ${describeError(error)}`),
        );
      adoptPending = logResume.resumed === false;
      matchAtStart = matches.current;
    };

    /**
     * Without a resume point the match is the panel's active one when the
     * server confirms it, see {@link MatchTracker.adopt}; one that began while
     * the panel was away already has its own id.
     */
    const adoptMatch = async (hello: HelloOk) => {
      if (!adoptPending) return;
      adoptPending = false;
      const info = await snapshots.readServerInfo();
      if (matches.current !== matchAtStart) return;
      if (info) {
        matches.adopt(hello, {
          layer: info.currentLayer,
          playTimeSeconds: info.matchStartTime,
        });
      } else {
        matches.newGame();
      }
    };

    const offReady = client.on('ready', (hello) => {
      if (reading === null) startReading();
      void adoptMatch(hello).catch((error: unknown) =>
        logger.error(`panel bridge: match id: ${describeError(error)}`),
      );
    });

    let savedResume = '';
    const resumeState = () => ({
      log_pos: logResume.currentPos(),
      match_id: matches.current,
      roster: roster.toJSON(),
    });
    const offFlushed = journal.onFlushed(() => {
      if (reading === null) return;
      const next = resumeState();
      const serialized = JSON.stringify(next);
      if (serialized === savedResume) return;
      journal.writeResume(next);
      savedResume = serialized;
    });

    if (journal.localRun !== null) startReading();
    client.start();

    return {
      async destroy() {
        for (const off of [...offRcon, offBanList, offRemoved, offReady]) {
          off();
        }
        detachCommands();
        bans.dispose();
        snapshots.stop();
        offFlushed();
        try {
          if (reading) {
            await reading;
            await logResume.drainToEof();
            logResume.close();
            journal.writeResume(resumeState());
          }
        } finally {
          client.stop();
          journal.close();
        }
      },
    };
  },
});
