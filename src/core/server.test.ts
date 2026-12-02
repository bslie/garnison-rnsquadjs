import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TConfig, TPlugin } from '../types';
import { bridgeOwnsLogs, initLogs } from './server';

const plugin = (name: string, enabled: boolean): TPlugin =>
  ({ name, enabled, options: {} }) as TPlugin;

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rnsq-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const config = (plugins: TPlugin[]): TConfig =>
  ({
    id: 1,
    plugins,
    logFilePath: path.join(dir, 'SquadGame.log'),
    adminsFilePath: path.join(dir, 'Admins.cfg'),
  }) as TConfig;

describe('bridgeOwnsLogs', () => {
  it('is true only when panelBridge is enabled', () => {
    expect(bridgeOwnsLogs(config([plugin('panelBridge', true)]))).toBe(true);
    expect(bridgeOwnsLogs(config([plugin('panelBridge', false)]))).toBe(false);
    expect(bridgeOwnsLogs(config([plugin('rnsLogs', true)]))).toBe(false);
    expect(bridgeOwnsLogs(config([]))).toBe(false);
  });
});

describe('initLogs with the bridge enabled', () => {
  it('starts no tail and hands out a plain emitter', async () => {
    const logs = await initLogs(config([plugin('panelBridge', true)]));

    expect(logs.logsEmitter).toBeInstanceOf(EventEmitter);
    expect(logs.logsEmitter.constructor).toBe(EventEmitter);
    await expect(logs.close()).resolves.toBeUndefined();
  });

  it('still reads the admins file', async () => {
    fs.writeFileSync(
      path.join(dir, 'Admins.cfg'),
      'Group=Moderator:kick,ban\nAdmin=76561198000000001:Moderator\n',
    );

    const logs = await initLogs(config([plugin('panelBridge', true)]));

    await expect(logs.getAdmins()).resolves.toEqual({
      '76561198000000001': { kick: true, ban: true },
    });
  });
});
