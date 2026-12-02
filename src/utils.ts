import chalk from 'chalk';
import { LoadSlotConfigsOptions, loadSlotConfigs } from './config/load-config';
import { TConfig } from './types';

const tag = chalk.yellow('[SquadJS]');

export const getConfigs = (
  opts: LoadSlotConfigsOptions = {},
): TConfig[] | null => {
  const { slotsDir, configs, errors } = loadSlotConfigs(opts);
  for (const error of errors) console.log(tag, chalk.red(error));

  if (!configs.length) {
    console.log(tag, chalk.red(`No valid slot configs in ${slotsDir}.`));
    return null;
  }

  return configs;
};
