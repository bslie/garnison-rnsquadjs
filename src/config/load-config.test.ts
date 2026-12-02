import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkConfigs, loadSlotConfigs } from './load-config';

const SERVER_A = '0190a3c4-1111-7000-8000-000000000001';
const SERVER_B = '0190a3c4-2222-7000-8000-000000000002';
const SERVER_C = '0190a3c4-3333-7000-8000-000000000003';
const SECRET = 'RCON_SECRET_7f3a';

let root: string;
let slotsDir: string;
let credentialsDir: string;

const slotConfig = (overrides: Record<string, unknown> = {}) => ({
  server_id: SERVER_A,
  id: 1,
  rcon: { port: 21124, password: '${RCON_PASSWORD}' },
  logDir: '/srv/squad/slots/1/saved/Logs',
  plugins: [],
  ...overrides,
});

const writeSlot = (slot: string, config: unknown, serverDir = slot): void => {
  const dir = path.join(root, 'servers', serverDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'rnsquadjs.json'),
    typeof config === 'string' ? config : JSON.stringify(config),
  );
  fs.symlinkSync(dir, path.join(slotsDir, slot));
};

const writeCredentials = (name: string, text: string): void =>
  fs.writeFileSync(path.join(credentialsDir, name), text);

const load = () => loadSlotConfigs({ slotsDir, credentialsDir });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rnsq-'));
  slotsDir = path.join(root, 'slots');
  credentialsDir = path.join(root, 'credentials');
  fs.mkdirSync(slotsDir);
  fs.mkdirSync(credentialsDir);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.RCON_PASSWORD;
  delete process.env.MONGO_URI;
});

describe('loadSlotConfigs', () => {
  it('loads a slot through its symlink and derives paths', () => {
    writeSlot('1', slotConfig({ mapsName: 'heli.json' }), SERVER_A);
    writeCredentials('slots_1.env', `RCON_PASSWORD=${SECRET}\n`);

    const { configs, errors } = load();

    expect(errors).toEqual([]);
    expect(configs).toEqual([
      {
        id: 1,
        serverId: SERVER_A,
        slot: '1',
        host: '127.0.0.1',
        port: 21124,
        password: SECRET,
        logDir: '/srv/squad/slots/1/saved/Logs',
        logFilePath: '/srv/squad/slots/1/saved/Logs/SquadGame.log',
        adminsFilePath: path.join(slotsDir, '1', 'config', 'Admins.cfg'),
        mapsName: 'heli.json',
        mapsRegExp: undefined,
        db: undefined,
        database: undefined,
        plugins: [],
      },
    ]);
  });

  it('defaults mapsName, plugin enabled and options, and keeps adminsFile', () => {
    writeSlot(
      '1',
      slotConfig({
        adminsFile: '/etc/squad/Admins.cfg',
        plugins: [{ name: 'broadcast' }],
      }),
    );
    writeCredentials('slots_1.env', 'RCON_PASSWORD=x\n');

    const [config] = load().configs;

    expect(config.mapsName).toBe('vanilla.json');
    expect(config.adminsFilePath).toBe('/etc/squad/Admins.cfg');
    expect(config.plugins).toEqual([
      { name: 'broadcast', enabled: false, options: {} },
    ]);
  });

  it('resolves a relative logDir against the slot directory', () => {
    writeSlot('1', slotConfig({ logDir: 'saved/Logs' }));
    writeCredentials('slots_1.env', 'RCON_PASSWORD=x\n');

    const [config] = load().configs;

    expect(config.logFilePath).toBe(
      path.join(slotsDir, '1', 'saved', 'Logs', 'SquadGame.log'),
    );
  });

  it('expands variables only from the credential files', () => {
    process.env.RCON_PASSWORD = 'from-process-env';
    process.env.MONGO_URI = 'mongodb://process-env';
    writeSlot('1', slotConfig({ db: '${MONGO_URI}' }));
    writeCredentials('slots_1.env', `RCON_PASSWORD=${SECRET}\n`);

    const { configs, errors } = load();

    expect(configs).toEqual([]);
    expect(errors).toEqual(['slot 1: db: unresolved variable ${MONGO_URI}']);
  });

  it('lets slots_<slot>.env override common.env', () => {
    writeSlot(
      '1',
      slotConfig({
        db: 'mongodb://${MONGO_HOST}/',
        database: '${DATABASE}',
      }),
    );
    writeCredentials(
      'common.env',
      'MONGO_HOST=127.0.0.1:27017\nDATABASE=common\nRCON_PASSWORD=common\n',
    );
    writeCredentials('slots_1.env', `RCON_PASSWORD=${SECRET}\nDATABASE=slot\n`);

    const [config] = load().configs;

    expect(config.password).toBe(SECRET);
    expect(config.db).toBe('mongodb://127.0.0.1:27017/');
    expect(config.database).toBe('slot');
  });

  it('reports an unresolved variable by path without any secret value', () => {
    writeSlot(
      '1',
      slotConfig({
        plugins: [
          { name: 'rnsLogs', options: { activityBridgeToken: '${TOKEN}' } },
        ],
      }),
    );
    writeCredentials('slots_1.env', `RCON_PASSWORD=${SECRET}\n`);
    writeCredentials('common.env', `OTHER=${SECRET}\n`);

    const { configs, errors } = load();

    expect(configs).toEqual([]);
    expect(errors).toEqual([
      'slot 1: plugins[0].options.activityBridgeToken: unresolved variable ${TOKEN}',
    ]);
    expect(errors.join('\n')).not.toContain(SECRET);
  });

  it('does not resolve anything without a credentials directory', () => {
    writeSlot('1', slotConfig());

    const { errors } = loadSlotConfigs({ slotsDir, credentialsDir: '' });

    expect(errors).toEqual([
      'slot 1: rcon.password: unresolved variable ${RCON_PASSWORD}',
    ]);
  });

  it('names the slot and JSON path of schema errors, without values', () => {
    writeSlot(
      '1',
      slotConfig({
        server_id: 'not-a-uuid',
        id: 0,
        rcon: { port: '21124', password: SECRET },
        plugins: [{ name: 'x', enabled: true, extra: SECRET }],
      }),
    );

    const { configs, errors } = load();

    expect(configs).toEqual([]);
    expect(errors).toEqual([
      'slot 1: server_id: Invalid uuid',
      'slot 1: id: Number must be greater than 0',
      'slot 1: rcon.port: Expected number, received string',
      "slot 1: plugins[0]: Unrecognized key(s) in object: 'extra'",
    ]);
    expect(errors.join('\n')).not.toContain(SECRET);
  });

  it('rejects unknown top-level keys', () => {
    writeSlot('1', slotConfig({ ftp: { username: 'u', password: 'p' } }));
    writeCredentials('slots_1.env', 'RCON_PASSWORD=x\n');

    expect(load().errors).toEqual([
      "slot 1: (root): Unrecognized key(s) in object: 'ftp'",
    ]);
  });

  it('reports invalid JSON without quoting the file', () => {
    writeSlot(
      '1',
      `{"server_id": "${SERVER_A}", "rcon": {"password": "${SECRET}"`,
    );
    writeSlot('2', slotConfig({ server_id: SERVER_B, id: 2 }));
    writeCredentials('common.env', 'RCON_PASSWORD=x\n');

    const { configs, errors } = load();

    expect(configs.map((c) => c.slot)).toEqual(['2']);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^slot 1: rnsquadjs\.json is not valid JSON/);
    expect(errors[0]).not.toContain(SECRET);
  });

  it('reports a slot without rnsquadjs.json', () => {
    fs.mkdirSync(path.join(slotsDir, '4'));

    expect(load().errors).toEqual([
      'slot 4: cannot read rnsquadjs.json (ENOENT)',
    ]);
  });

  it('invalidates every slot that shares a server_id or id', () => {
    writeSlot('1', slotConfig({ server_id: SERVER_A, id: 1 }));
    writeSlot('2', slotConfig({ server_id: SERVER_A, id: 2 }));
    writeSlot('3', slotConfig({ server_id: SERVER_B, id: 7 }));
    writeSlot('4', slotConfig({ server_id: SERVER_C, id: 7 }));
    writeSlot(
      '5',
      slotConfig({ server_id: '0190a3c4-5555-7000-8000-000000000005', id: 5 }),
    );
    writeCredentials('common.env', 'RCON_PASSWORD=x\n');

    const { configs, errors } = load();

    expect(configs.map((c) => c.slot)).toEqual(['5']);
    expect(errors).toEqual([
      'slot 1: server_id: also used by slot 2',
      'slot 2: server_id: also used by slot 1',
      'slot 3: id: also used by slot 4',
      'slot 4: id: also used by slot 3',
    ]);
  });

  it('returns slots in numeric slot order and skips stray files', () => {
    const ids: Record<string, number> = { '10': 10, '2': 2, '1': 1 };
    for (const [slot, id] of Object.entries(ids)) {
      writeSlot(
        slot,
        slotConfig({
          server_id: `0190a3c4-0000-7000-8000-0000000000${String(id).padStart(2, '0')}`,
          id,
        }),
      );
    }
    fs.writeFileSync(path.join(slotsDir, 'README'), '');
    writeCredentials('common.env', 'RCON_PASSWORD=x\n');

    const { configs, errors } = load();

    expect(errors).toEqual([]);
    expect(configs.map((c) => c.slot)).toEqual(['1', '2', '10']);
  });

  it('reports a dangling slot link', () => {
    fs.symlinkSync(path.join(root, 'missing'), path.join(slotsDir, '3'));

    expect(load().errors).toEqual([
      'slot 3: link target is unreachable (ENOENT)',
    ]);
  });

  it('reports a missing slots directory', () => {
    const missing = path.join(root, 'nope');

    expect(
      loadSlotConfigs({ slotsDir: missing, credentialsDir }).errors,
    ).toEqual([`cannot read slots directory ${missing} (ENOENT)`]);
  });

  it('takes the directories from the environment by default', () => {
    writeSlot('1', slotConfig());
    writeCredentials('slots_1.env', 'RCON_PASSWORD=x\n');
    const saved = {
      slots: process.env.RNSQUADJS_SLOTS_DIR,
      credentials: process.env.CREDENTIALS_DIRECTORY,
    };
    process.env.RNSQUADJS_SLOTS_DIR = slotsDir;
    process.env.CREDENTIALS_DIRECTORY = credentialsDir;
    try {
      const { slotsDir: used, configs } = loadSlotConfigs();
      expect(used).toBe(slotsDir);
      expect(configs).toHaveLength(1);
    } finally {
      if (saved.slots === undefined) delete process.env.RNSQUADJS_SLOTS_DIR;
      else process.env.RNSQUADJS_SLOTS_DIR = saved.slots;
      if (saved.credentials === undefined)
        delete process.env.CREDENTIALS_DIRECTORY;
      else process.env.CREDENTIALS_DIRECTORY = saved.credentials;
    }
  });
});

describe('config.example.json', () => {
  it('is a valid slot config with the variables of .env.example', () => {
    const repo = path.resolve(__dirname, '..', '..');
    fs.mkdirSync(path.join(slotsDir, '1'));
    fs.copyFileSync(
      path.join(repo, 'config.example.json'),
      path.join(slotsDir, '1', 'rnsquadjs.json'),
    );
    fs.copyFileSync(
      path.join(repo, '.env.example'),
      path.join(credentialsDir, 'common.env'),
    );

    const { configs, errors } = load();

    expect(errors).toEqual([]);
    expect(configs).toHaveLength(1);
  });
});

describe('checkConfigs', () => {
  it('passes and summarises valid slots', () => {
    writeSlot(
      '1',
      slotConfig({
        plugins: [{ name: 'a', enabled: true }, { name: 'b' }],
      }),
    );
    writeCredentials('slots_1.env', `RCON_PASSWORD=${SECRET}\n`);

    const result = checkConfigs({ slotsDir, credentialsDir });

    expect(result).toEqual({
      ok: true,
      lines: [
        `slot 1: ok (server ${SERVER_A}, id 1, 1 of 2 plugins enabled)`,
        '1 slot config(s) valid',
      ],
    });
  });

  it('fails with one line per error and no secrets', () => {
    writeSlot('1', slotConfig());
    writeSlot(
      '2',
      slotConfig({ server_id: SERVER_B, id: 2, rcon: { port: 1 } }),
    );
    writeCredentials('slots_1.env', `RCON_PASSWORD=${SECRET}\n`);

    const result = checkConfigs({ slotsDir, credentialsDir });

    expect(result.ok).toBe(false);
    expect(result.lines).toEqual([
      `slot 1: ok (server ${SERVER_A}, id 1, 0 of 0 plugins enabled)`,
      'slot 2: rcon.password: Required',
      '1 error(s), 1 slot config(s) valid',
    ]);
    expect(result.lines.join('\n')).not.toContain(SECRET);
  });

  it('passes on an empty slots directory and says so', () => {
    expect(checkConfigs({ slotsDir, credentialsDir })).toEqual({
      ok: true,
      lines: [`no slots in ${slotsDir}`, '0 slot config(s) valid'],
    });
  });
});
