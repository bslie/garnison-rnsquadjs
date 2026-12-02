import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getConfigs, stateDir, statePath } from './utils';

let root: string;
let slotsDir: string;
let credentialsDir: string;

const writeSlot = (slot: string, config: Record<string, unknown>): void => {
  fs.mkdirSync(path.join(slotsDir, slot));
  fs.writeFileSync(
    path.join(slotsDir, slot, 'rnsquadjs.json'),
    JSON.stringify(config),
  );
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rnsq-'));
  slotsDir = path.join(root, 'slots');
  credentialsDir = path.join(root, 'credentials');
  fs.mkdirSync(slotsDir);
  fs.mkdirSync(credentialsDir);
  fs.writeFileSync(
    path.join(credentialsDir, 'common.env'),
    'RCON_PASSWORD=x\n',
  );
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('getConfigs', () => {
  it('returns the valid slots and logs the broken ones', () => {
    writeSlot('1', {
      server_id: '0190a3c4-1111-7000-8000-000000000001',
      id: 1,
      rcon: { port: 21124, password: '${RCON_PASSWORD}' },
      logDir: '/logs/1',
    });
    writeSlot('2', { id: 2 });

    const configs = getConfigs({ slotsDir, credentialsDir });

    expect(configs?.map((c) => c.slot)).toEqual(['1']);
    expect(console.log).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('slot 2: server_id: Required'),
    );
  });

  it('returns null when no slot is valid', () => {
    expect(getConfigs({ slotsDir, credentialsDir })).toBeNull();
    expect(console.log).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining(`No valid slot configs in ${slotsDir}`),
    );
  });
});

describe('statePath', () => {
  beforeEach(() => {
    vi.stubEnv('STATE_DIRECTORY', root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('resolves relative parts under STATE_DIRECTORY', () => {
    expect(stateDir()).toBe(root);
    expect(statePath('csv', '1')).toBe(path.join(root, 'csv', '1'));
  });

  it('accepts absolute paths inside STATE_DIRECTORY', () => {
    const inside = path.join(root, 'koth');
    expect(statePath(inside)).toBe(inside);
  });

  it('rejects absolute paths outside STATE_DIRECTORY', () => {
    expect(() => statePath('/srv/telemetry')).toThrow(
      /outside the state directory/,
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('/srv/telemetry'),
    );
  });

  it('rejects relative paths that climb out of STATE_DIRECTORY', () => {
    expect(() => statePath('..', 'escape')).toThrow(
      /outside the state directory/,
    );
  });

  it('uses the first entry when systemd lists several directories', () => {
    vi.stubEnv('STATE_DIRECTORY', `${root}:/var/lib/other`);
    expect(statePath('a')).toBe(path.join(root, 'a'));
  });

  it('falls back to the working directory without STATE_DIRECTORY', () => {
    vi.stubEnv('STATE_DIRECTORY', '');
    expect(stateDir()).toBe(process.cwd());
    expect(statePath('csv')).toBe(path.join(process.cwd(), 'csv'));
  });
});
