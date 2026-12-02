import { TConfig } from '../types';

export interface StartServersResult {
  started: TConfig[];
  failed: TConfig[];
}

/**
 * Starts every server at once, so one that waits for RCON or fails does not
 * hold up the others.
 */
export const startServers = async (
  configs: TConfig[],
  start: (config: TConfig) => Promise<void>,
  onError: (config: TConfig, error: unknown) => void,
): Promise<StartServersResult> => {
  const results = await Promise.allSettled(
    configs.map((config) => start(config)),
  );

  const started: TConfig[] = [];
  const failed: TConfig[] = [];
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      started.push(configs[i]);
    } else {
      failed.push(configs[i]);
      onError(configs[i], result.reason);
    }
  });

  return { started, failed };
};
