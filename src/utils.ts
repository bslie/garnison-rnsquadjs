import chalk from 'chalk';
import path from 'path';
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

/**
 * systemd may list several state directories separated by colons; the first
 * one is the writable one for this unit.
 */
export const stateDir = (): string =>
  path.resolve(process.env.STATE_DIRECTORY?.split(':')[0] || process.cwd());

export const isInStateDir = (target: string): boolean => {
  const rel = path.relative(stateDir(), path.resolve(target));
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
};

/**
 * Resolves a plugin file path under the state directory. Relative parts are
 * joined to it; an absolute part that points outside it is rejected.
 */
export const statePath = (...parts: string[]): string => {
  const target = path.resolve(stateDir(), ...parts);
  if (!isInStateDir(target)) {
    const message = `Path ${target} is outside the state directory ${stateDir()}`;
    console.log(tag, chalk.red(message));
    throw new Error(message);
  }
  return target;
};
