import { initLogger } from '../logger';
import { initPlugins } from '../plugins';
import { pluginCommandSink } from '../plugins/panel-bridge';
import { serversState } from '../serversState';
import { TSquadJS } from '../types';
import { initEvents } from './events';
import { initMaps } from './maps';
import { initState } from './state';

const describeError = (error: unknown): string =>
  error instanceof Error ? (error.stack ?? error.message) : String(error);

export const initSquadJS = async ({
  id,
  serverId,
  slot,
  logDir,
  mapsName,
  plugins,
  rcon,
  logs,
}: TSquadJS) => {
  const { rconEmitter, execute } = rcon;
  const { logsEmitter, getAdmins } = logs;
  const logger = initLogger(id, true);
  const { localEmitter, coreEmitter } = initEvents({
    rconEmitter,
    logsEmitter,
    onListenerError: (event, error) =>
      logger.error(
        `Listener of ${String(event)} failed on server ${serverId}: ${describeError(error)}`,
      ),
  });
  const maps = await initMaps(mapsName, logger);

  serversState[id] = {
    id,
    serverId,
    slot,
    logDir,
    rcon,
    logs,
    listener: localEmitter,
    coreListener: coreEmitter,
    execute,
    logger,
    maps,
    plugins,
  };

  await initState(id, getAdmins);
  await initPlugins(id, pluginCommandSink(serverId));
};
