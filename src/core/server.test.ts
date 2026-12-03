import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TConfig, TPlugin } from '../types';
import { bridgeOwnsLogs, initLogs, waitForRcon } from './server';
import { SquadRcon } from './squad-rcon';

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

describe('waitForRcon', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const fakeRcon = () => {
    const emitter = new EventEmitter();
    const init = vi.fn(() => Promise.reject(new Error('connect ECONNREFUSED')));
    return Object.assign(emitter, { init }) as unknown as Pick<
      SquadRcon,
      'once' | 'init'
    >;
  };

  it('keeps waiting past the log interval and never rejects', async () => {
    const onWaiting = vi.fn();
    const rcon = fakeRcon();
    let settled = false;
    const done = waitForRcon(rcon, { logIntervalMs: 120000, onWaiting }).then(
      () => {
        settled = true;
      },
    );

    await vi.advanceTimersByTimeAsync(300000);

    expect(settled).toBe(false);
    expect(onWaiting).toHaveBeenCalledTimes(2);
    expect(onWaiting).toHaveBeenLastCalledWith(240000);

    (rcon as unknown as EventEmitter).emit('connected');
    await done;
    expect(settled).toBe(true);
  });

  it('resolves immediately when RCON connects on the first try', async () => {
    const onWaiting = vi.fn();
    const rcon = fakeRcon();
    const done = waitForRcon(rcon, { logIntervalMs: 120000, onWaiting });

    (rcon as unknown as EventEmitter).emit('connected');
    await done;
    await vi.advanceTimersByTimeAsync(240000);

    expect(onWaiting).not.toHaveBeenCalled();
  });

  it('stops warning after the connection is established', async () => {
    const onWaiting = vi.fn();
    const rcon = fakeRcon();
    const done = waitForRcon(rcon, { logIntervalMs: 1000, onWaiting });

    await vi.advanceTimersByTimeAsync(1000);
    (rcon as unknown as EventEmitter).emit('connected');
    await done;
    await vi.advanceTimersByTimeAsync(5000);

    expect(onWaiting).toHaveBeenCalledTimes(1);
  });

  it('does not keep the process alive while waiting', () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const rcon = fakeRcon();
    void waitForRcon(rcon, { logIntervalMs: 120000, onWaiting: () => {} });

    const handle = setIntervalSpy.mock.results[0].value as {
      hasRef(): boolean;
    };
    expect(handle.hasRef()).toBe(false);
    (rcon as unknown as EventEmitter).emit('connected');
  });
});
