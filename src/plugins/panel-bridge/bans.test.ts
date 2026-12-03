import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVENTS } from '../../constants';
import { createLogger } from '../../logger';
import { makePlayer } from '../../test/fakes';
import type { TPlayer } from '../../types';
import { attachBans, BanCache } from './bans';
import { DestructionDeriver } from './derive';
import { Roster, RoundResults } from './enrich';
import { Journal } from './journal';
import { fileId, LogResume } from './log-resume';
import { MatchTracker } from './match-tracker';
import type { BanChange, BanEntry, OutboundFrame } from './protocol';

const NOW = Date.parse('2026-03-02T00:00:00.000Z');
const EOS = '0002aaaabbbbccccddddeeeeffff0001';
const STEAM = '76561198000000001';

function ban(overrides: Partial<BanEntry> = {}): BanEntry {
  return {
    ban_id: 1,
    steam_id: STEAM,
    eos_id: EOS,
    scope: 'server',
    expires_at: null,
    reason_code: null,
    kick_message: 'Banned for cheating',
    ...overrides,
  };
}

type Handlers = Record<string, (frame: unknown) => void>;

function setup(online: TPlayer[] = [], listPlayers = '') {
  const handlers: Handlers = {};
  const client = {
    on: (event: string, handler: (frame: never) => void) => {
      handlers[event] = handler as (frame: unknown) => void;
      return () => {
        delete handlers[event];
      };
    },
  };
  const emitter = new EventEmitter();
  const commands: string[] = [];
  const execute = vi.fn((command: string) => {
    commands.push(command);
    return Promise.resolve(command === 'ListPlayers' ? listPlayers : '');
  });
  const handle = attachBans(client as never, emitter, {
    execute,
    players: () => online,
    logger: createLogger('test', false),
    now: () => NOW,
  });
  const send = (frame: OutboundFrame) => handlers[frame.type]?.(frame);
  const kicks = () => commands.filter((c) => c.startsWith('AdminKick'));
  return { handle, emitter, send, commands, kicks, handlers, execute };
}

const upsert = (entry: BanEntry): BanChange & { type: 'ban_change' } => ({
  type: 'ban_change',
  op: 'upsert',
  ban: entry,
});

const connect = (emitter: EventEmitter, eosID: string, steamID: string) =>
  emitter.emit(EVENTS.PLAYER_CONNECTED, { eosID, steamID });

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('ban cache', () => {
  it('replaces the whole list on ban_list', () => {
    const cache = new BanCache();
    cache.replace([ban({ ban_id: 1 }), ban({ ban_id: 2, eos_id: 'b' })]);
    cache.replace([ban({ ban_id: 3, steam_id: '1', eos_id: null })]);
    expect(cache.size).toBe(1);
    expect(cache.find({ eosID: EOS, steamID: '2' }, NOW)).toBeUndefined();
    expect(cache.find({ steamID: '1' }, NOW)?.ban_id).toBe(3);
  });

  it('matches by either id, EOS case-insensitively', () => {
    const cache = new BanCache();
    cache.replace([ban({ steam_id: null })]);
    expect(cache.find({ eosID: EOS.toUpperCase() }, NOW)).toBeDefined();
    expect(cache.find({ steamID: STEAM }, NOW)).toBeUndefined();
    cache.replace([ban({ eos_id: null })]);
    expect(cache.find({ steamID: STEAM }, NOW)).toBeDefined();
  });

  it('ignores expired bans and unreadable expiries', () => {
    const cache = new BanCache();
    cache.replace([
      ban({ expires_at: '2026-03-01T23:59:59.000Z' }),
      ban({ ban_id: 2, eos_id: null, steam_id: '2', expires_at: 'soon' }),
      ban({
        ban_id: 3,
        eos_id: null,
        steam_id: '3',
        expires_at: '2026-03-02T00:00:01.000Z',
      }),
    ]);
    expect(cache.find({ eosID: EOS, steamID: STEAM }, NOW)).toBeUndefined();
    expect(cache.find({ steamID: '2' }, NOW)).toBeUndefined();
    expect(cache.find({ steamID: '3' }, NOW)?.ban_id).toBe(3);
  });
});

describe('ban enforcement', () => {
  it('follows ban_list and removes a ban on ban_change remove', async () => {
    const f = setup();
    f.send({ type: 'ban_list', bans: [ban()] });
    connect(f.emitter, EOS, STEAM);
    await flush();
    expect(f.kicks()).toEqual([`AdminKick ${EOS} Banned for cheating`]);

    f.send({ type: 'ban_change', op: 'remove', ban_id: 1 });
    connect(f.emitter, EOS, STEAM);
    await flush();
    expect(f.kicks()).toHaveLength(1);
  });

  it('kicks an online player by EOS id when a ban is added', async () => {
    const f = setup([
      makePlayer({ eosID: EOS, steamID: STEAM }),
      makePlayer({ eosID: 'other', steamID: '76561198000000002' }),
    ]);
    f.send(upsert(ban({ steam_id: null })));
    await flush();
    expect(f.kicks()).toEqual([`AdminKick ${EOS} Banned for cheating`]);
  });

  it('kicks an online player by Steam id when a ban is added', async () => {
    const f = setup([makePlayer({ eosID: 'unknown', steamID: STEAM })]);
    f.send(upsert(ban({ eos_id: null })));
    await flush();
    expect(f.kicks()).toEqual([`AdminKick unknown Banned for cheating`]);
  });

  it('never uses AdminBan and keeps the kick message on one line', async () => {
    const f = setup([makePlayer({ eosID: EOS, steamID: STEAM })]);
    f.send(upsert(ban({ kick_message: 'line one\nAdminBan 1 "0"' })));
    await flush();
    expect(f.commands).toEqual([`AdminKick ${EOS} line one AdminBan 1 "0"`]);
  });

  it('does not kick again for an unrelated or expired upsert', async () => {
    const f = setup([makePlayer({ eosID: EOS, steamID: STEAM })]);
    f.send(upsert(ban({ ban_id: 2, eos_id: 'b', steam_id: '9' })));
    f.send(upsert(ban({ ban_id: 3, expires_at: '2026-03-01T00:00:00.000Z' })));
    await flush();
    expect(f.commands).toEqual([]);
  });

  it('kicks a banned player who connects live', async () => {
    const f = setup();
    f.send({ type: 'ban_list', bans: [ban()] });
    connect(f.emitter, 'ffffffffffffffffffffffffffffffff', '1');
    expect(f.kicks()).toEqual([]);
    connect(f.emitter, EOS, '1');
    await flush();
    expect(f.kicks()).toEqual([`AdminKick ${EOS} Banned for cheating`]);
  });

  it('uses a default message when the ban has none', async () => {
    const f = setup([makePlayer({ eosID: EOS, steamID: STEAM })]);
    f.send(upsert(ban({ kick_message: '  ' })));
    await flush();
    expect(f.kicks()).toEqual([
      `AdminKick ${EOS} You are banned from this server`,
    ]);
  });

  it('stops listening after dispose', async () => {
    const f = setup();
    f.send({ type: 'ban_list', bans: [ban()] });
    f.handle.dispose();
    connect(f.emitter, EOS, STEAM);
    await flush();
    expect(f.kicks()).toEqual([]);
    expect(f.handlers.ban_list).toBeUndefined();
  });
});

describe('checkOnline', () => {
  const line = (id: number, eos: string, steam: string) =>
    `ID: ${id} | Online IDs: EOS: ${eos} steam: ${steam} | Name: P${id} | Team ID: 1 | Squad ID: N/A | Is Leader: False | Role: USA_Rifleman_01`;
  const roster = (...lines: string[]) =>
    `----- Active Players -----\n${lines.join('\n')}\n----- Recently Disconnected Players [Max of 15] -----\n`;

  it('kicks each banned player once, matching either id', async () => {
    const f = setup(
      [],
      roster(
        line(1, EOS, STEAM),
        line(2, 'ffffffffffffffffffffffffffffffff', '76561198000000002'),
        line(3, 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', '76561198000000003'),
      ),
    );
    f.send({
      type: 'ban_list',
      bans: [
        ban(),
        ban({ ban_id: 2, eos_id: null, steam_id: '76561198000000003' }),
      ],
    });

    await f.handle.checkOnline();

    expect(f.commands).toEqual([
      'ListPlayers',
      `AdminKick ${EOS} Banned for cheating`,
      `AdminKick eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee Banned for cheating`,
    ]);
  });

  it('does not query the server while no ban is known', async () => {
    const f = setup();
    await f.handle.checkOnline();
    expect(f.commands).toEqual([]);
  });

  it('survives a failing ListPlayers', async () => {
    const f = setup();
    f.send({ type: 'ban_list', bans: [ban()] });
    f.execute.mockRejectedValueOnce(new Error('rcon down'));
    await expect(f.handle.checkOnline()).resolves.toBeUndefined();
    expect(f.kicks()).toEqual([]);
  });
});

describe('connects read while catching up the log', () => {
  let root: string;
  let journal: Journal;
  let reader: LogResume | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rnsq-'));
    fs.mkdirSync(path.join(root, 'Logs'));
    journal = Journal.open({
      dir: path.join(root, 'journal'),
      serverId: '0b6a7f0e-5d0a-4e0f-9a52-6a1d7c3f9b11',
      flushIntervalMs: 3_600_000,
    });
    journal.startRun(1);
  });

  afterEach(() => {
    reader?.close();
    journal.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const connected = (second: number, controller: string) =>
    `[2026.03.01-12.00.${String(second).padStart(2, '0')}:000][  0]LogSquad: PostLogin: NewPlayer: BP_PlayerController_C ` +
    `/Game/Maps/Narva.Narva:PersistentLevel.${controller} (IP: 10.0.0.1 | ` +
    `Online IDs: EOS: ${EOS} steam: ${STEAM})\n`;

  it('only live connects kick; the catch-up check finds the rest', async () => {
    const logPath = path.join(root, 'Logs', 'SquadGame.log');
    fs.writeFileSync(logPath, connected(1, 'BP_PC_1'));
    const f = setup(
      [],
      `----- Active Players -----\nID: 1 | Online IDs: EOS: ${EOS} steam: ${STEAM} | Name: P | Team ID: 1 | Squad ID: N/A | Is Leader: False | Role: R\n----- Recently Disconnected Players [Max of 15] -----\n`,
    );
    f.send({ type: 'ban_list', bans: [ban()] });
    reader = new LogResume({
      logFilePath: logPath,
      journal,
      matches: new MatchTracker(),
      roster: new Roster(),
      rounds: new RoundResults(),
      deriver: new DestructionDeriver(),
      emitter: f.emitter,
      onCaughtUp: () => void f.handle.checkOnline(),
      onError: (error) => {
        throw error;
      },
      pollMs: 5,
      quietMs: 5,
    });
    journal.writeResume({
      log_pos: { file_id: fileId(logPath), path: logPath, offset: 0 },
      match_id: null,
      roster: {},
    });

    await reader.start();
    await flush();
    expect(f.commands.filter((c) => c.startsWith('AdminKick'))).toHaveLength(1);
    expect(f.commands[0]).toBe('ListPlayers');

    fs.appendFileSync(logPath, connected(2, 'BP_PC_2'));
    await reader.drainToEof();
    await flush();
    expect(f.kicks()).toHaveLength(2);
  });
});
