import { EventEmitter } from 'node:events';
import { LogsReader, TLogReaderOptions } from 'squad-logs';
import { TConfig, TLogs, TRcon } from '../types';
import { SquadRcon as Rcon } from './squad-rcon';

const RCON_CONNECT_TIMEOUT = 120000;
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

export const initServer = async (config: TConfig) => {
  const { id, host, port, password } = config;

  const rcon = new Rcon({
    id,
    host,
    port,
    password,
  });

  return Promise.all([
    new Promise<TRcon>(async (res, rej) => {
      try {
        // rcon.init() в библиотеке реджектится на ПЕРВОМ 'close' (даже если
        // это транзиентная ошибка коннекта), при этом внутренний autoReconnect
        // продолжает дожимать подключение сам. Поэтому не полагаемся на init():
        // ждём событие 'connected' (шлётся при каждом успешном коннекте), а
        // реджект init() глушим. Иначе при первой ошибке коннекта initServer
        // падал, и initSquadJS/initState/плагины не запускались вовсе.
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error('RCON: не удалось подключиться за 120с')),
            RCON_CONNECT_TIMEOUT,
          );
          rcon.once('connected', () => {
            clearTimeout(timeout);
            resolve();
          });
          rcon.init().catch(() => undefined);
        });

        res({
          rconEmitter: rcon,
          close: rcon.close.bind(rcon),
          execute: rcon.execute.bind(rcon),
        });
      } catch (error) {
        rej(error);
      }
    }),
    initLogs(config),
  ]);
};
