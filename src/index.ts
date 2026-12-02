import chalk from 'chalk';
import { checkConfigs } from './config/load-config';
import { initServer, initSquadJS } from './core';
import { registerProcessHandlers } from './core/shutdown';
import { startServers } from './core/start-servers';
import { connectToDatabase } from './rnsdb';
import { TConfig, TError } from './types';
import { getConfigs } from './utils';

const tag = chalk.yellow('[SquadJS]');

const describeError = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  return (error as TError | null)?.message ?? String(error);
};

const startServer = async (config: TConfig): Promise<void> => {
  const [rcon, logs] = await initServer(config);

  await initSquadJS({
    rcon,
    logs,
    id: config.id,
    serverId: config.serverId,
    slot: config.slot,
    logDir: config.logDir,
    mapsName: config.mapsName,
    plugins: config.plugins,
    database: config.database,
  });

  if (config.db) {
    await connectToDatabase(config.db, config.database, config.id);
  }

  console.log(
    tag,
    chalk.green(
      `Server ${config.serverId} (slot ${config.slot}, id ${config.id}) started on ${config.host}:${config.port}, ${config.plugins.length} plugin(s) configured.`,
    ),
  );
};

const run = async (): Promise<void> => {
  registerProcessHandlers();

  const configs = getConfigs();
  if (!configs) return;

  await startServers(configs, startServer, (config, error) =>
    console.log(
      tag,
      chalk.red(
        `Server ${config.serverId} (slot ${config.slot}) failed to start: ${describeError(error)}`,
      ),
    ),
  );
};

if (process.argv.includes('--check-config')) {
  const { ok, lines } = checkConfigs();
  for (const line of lines) console.log(line);
  process.exitCode = ok ? 0 : 1;
} else {
  void run();
}
