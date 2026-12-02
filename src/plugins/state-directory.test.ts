import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVENTS } from '../constants';
import { createFakeState } from '../test/fakes';
import { TPluginOptions } from '../types';
import levelSync from './koth-lvl-sync';
import { officialKothDb } from './officialKothDb';
import { rnsLogs } from './rnsLogs';
import { rnsTelemetry } from './rnsTelemetry';

const STEAM = '76561190000000001';
const EOS = '0123456789abcdef0123456789abcdef';

const options = (value: Record<string, unknown>) =>
  value as unknown as TPluginOptions;

let stateRoot: string;

beforeEach(() => {
  stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rnsq-state-'));
  vi.stubEnv('STATE_DIRECTORY', stateRoot);
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(stateRoot, { recursive: true, force: true });
});

describe('plugin state directory', () => {
  it('rnsTelemetry creates its CSV directory under STATE_DIRECTORY', () => {
    const f = createFakeState({ id: 3 });
    rnsTelemetry(f.state, options({}));
    expect(fs.existsSync(path.join(stateRoot, 'telemetry', '3'))).toBe(true);
  });

  it('rnsLogs creates its log directory under STATE_DIRECTORY', async () => {
    const f = createFakeState({ id: 2 });
    rnsLogs(f.state, options({ logPath: 'logs' }));
    await vi.waitFor(() =>
      expect(fs.existsSync(path.join(stateRoot, 'logs'))).toBe(true),
    );
  });

  it('officialKothDb creates its KOTH folder under STATE_DIRECTORY', async () => {
    const f = createFakeState({ id: 4 });
    officialKothDb(f.state, options({ kothFolderPath: 'KOTH' }));
    await vi.waitFor(() =>
      expect(fs.existsSync(path.join(stateRoot, 'KOTH'))).toBe(true),
    );
  });

  it('levelSync writes the merged cfg under STATE_DIRECTORY and reads the configured file', async () => {
    const gameDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rnsq-game-'));
    const jsonDir = path.join(gameDir, 'json');
    fs.mkdirSync(jsonDir);
    fs.writeFileSync(
      path.join(jsonDir, `${STEAM}.json`),
      JSON.stringify({ 'save data': { xp: 100, 'total xp': 100 } }),
    );
    const cfgPath = path.join(gameDir, 'Admins.cfg');
    fs.writeFileSync(cfgPath, '');

    const f = createFakeState({ id: 5 });
    levelSync.setup({
      state: f.state,
      options: { jsonDir, cfgPath },
      logger: f.state.logger,
      registerDisposable: () => undefined,
    });
    f.listener.emit(EVENTS.PLAYER_CONNECTED, { steamID: STEAM, eosID: EOS });

    const out = path.join(stateRoot, 'Admins.cfg');
    await vi.waitFor(() => expect(fs.existsSync(out)).toBe(true));
    expect(fs.readFileSync(out, 'utf-8')).toContain(`${EOS}: LVL`);
    expect(fs.readFileSync(cfgPath, 'utf-8')).toBe('');

    fs.rmSync(gameDir, { recursive: true, force: true });
  });
});
