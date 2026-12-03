import chalk from 'chalk';
import { EventEmitter } from 'node:events';
import { LogsReader, TLogReaderOptions } from 'squad-logs';
import { TConfig, TLogs, TRcon } from '../types';
import { SquadRcon as Rcon } from './squad-rcon';

const RCON_WAIT_LOG_INTERVAL = 120000;
const BRIDGE_PLUGIN = 'panelBridge';

/** Whether the slot enables the panel bridge, which then reads the log itself. */
export const bridgeOwnsLogs = (config: Pick<TConfig, 'plugins'>): boolean =>
  config.plugins.some(({ name, enabled }) => name === BRIDGE_PLUGIN && enabled);

/**
 * Log access for a server. Normally `squad-logs` tails the file and emits its
 * events. When the bridge owns log reading, no tail is started: `logsEmitter`
 * is a plain emitter the bridge feeds with live events, and only the admins
 * file is read through `squad-logs`.
 */
export const initLogs = async (config: TConfig): Promise<TLogs> => {
  const { id, logFilePath, adminsFilePath } = config;
  const logsReader = new LogsReader({
    id,
    filePath: logFilePath,
    adminsFilePath,
    readType: 'local',
    autoReconnect: true,
  } satisfies TLogReaderOptions);

  if (bridgeOwnsLogs(config)) {
    const logsEmitter = new EventEmitter();
    logsEmitter.setMaxListeners(logsReader.getMaxListeners());
    return {
      logsEmitter,
      getAdmins: logsReader.getAdminsFile.bind(logsReader),
      close: async () => undefined,
    };
  }

  await logsReader.init();
  return {
    logsEmitter: logsReader,
    getAdmins: logsReader.getAdminsFile.bind(logsReader),
    close: logsReader.close.bind(logsReader),
  };
};

/**
 * Waits until RCON reports `connected`. Never rejects: the library's own
 * autoReconnect keeps trying, and a game server may be started long after
 * RNSquadJS, so the wait is open-ended. A warning is logged every
 * `logIntervalMs` while waiting. The interval is unref'd so it never keeps
 * the process alive on shutdown.
 */
export const waitForRcon = (
  rcon: Pick<Rcon, 'once' | 'init'>,
  {
    logIntervalMs,
    onWaiting,
  }: { logIntervalMs: number; onWaiting: (elapsedMs: number) => void },
): Promise<void> =>
  new Promise<void>((resolve) => {
    const startedAt = Date.now();
    const waiting = setInterval(
      () => onWaiting(Date.now() - startedAt),
      logIntervalMs,
    );
    waiting.unref();
    rcon.once('connected', () => {
      clearInterval(waiting);
      resolve();
    });
    // init() rejects on the first 'close', even for a transient connect
    // failure; autoReconnect carries on regardless, so the rejection is ignored.
    rcon.init().catch(() => undefined);
  });

export const initServer = async (config: TConfig) => {
  const { id, host, port, password } = config;

  const rcon = new Rcon({
    id,
    host,
    port,
    password,
  });

  return Promise.all([
    waitForRcon(rcon, {
      logIntervalMs: RCON_WAIT_LOG_INTERVAL,
      onWaiting: (elapsedMs) =>
        console.log(
          chalk.yellow('[SquadJS]'),
          chalk.yellow(
            `Server ${config.serverId} (slot ${config.slot}): RCON ${host}:${port} not connected after ${Math.round(elapsedMs / 1000)}s, still waiting`,
          ),
        ),
    }).then(
      (): TRcon => ({
        rconEmitter: rcon,
        close: rcon.close.bind(rcon),
        execute: rcon.execute.bind(rcon),
      }),
    ),
    initLogs(config),
  ]);
};
