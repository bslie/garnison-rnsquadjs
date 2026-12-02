import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DestructionDeriver } from './derive';
import { Roster, RoundResults } from './enrich';
import { channelEvent, Journal, type LogPos } from './journal';
import { fileId, LogResume, type LogResumeOptions } from './log-resume';
import { MatchTracker } from './match-tracker';
import type { BridgeEvent } from './protocol';

const SERVER_ID = '0b6a7f0e-5d0a-4e0f-9a52-6a1d7c3f9b11';
const NOW = new Date('2026-03-02T00:00:00.000Z');

let root: string;
let logDir: string;
let logPath: string;
let journal: Journal;
let readers: LogResume[];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rnsq-'));
  logDir = path.join(root, 'saved', 'Logs');
  logPath = path.join(logDir, 'SquadGame.log');
  fs.mkdirSync(logDir, { recursive: true });
  journal = Journal.open({
    dir: path.join(root, 'journal'),
    serverId: SERVER_ID,
    flushIntervalMs: 3_600_000,
  });
  journal.startRun(1);
  readers = [];
});

afterEach(() => {
  for (const reader of readers) reader.close();
  journal.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A timestamp whose seconds are `second`, so line order is visible. */
function stamp(second: number): string {
  return `[2026.03.01-12.00.${String(second).padStart(2, '0')}:000][  0]`;
}

/** A line that becomes an `ADMIN_BROADCAST` event carrying `message`. */
function broadcast(second: number, message: string): string {
  return `${stamp(second)}LogSquad: ADMIN COMMAND: Message broadcasted <${message}> from RCON\n`;
}

function connected(second: number, controller: string, n: number): string {
  return (
    `${stamp(second)}LogSquad: PostLogin: NewPlayer: BP_PlayerController_C ` +
    `/Game/Maps/Narva.Narva:PersistentLevel.${controller} (IP: 10.0.0.${n} | ` +
    `Online IDs: EOS: 0002aaaabbbbccccddddeeeeffff000${n} steam: 7656119800000000${n})\n`
  );
}

function newGame(second: number): string {
  return `${stamp(second)}LogWorld: Bringing World /Game/Maps/Narva/Gameplay_Layers/Narva_AAS_v1.Narva_AAS_v1\n`;
}

function noise(second: number): string {
  return `${stamp(second)}LogNet: nothing a parser cares about\n`;
}

function size(text: string): number {
  return Buffer.byteLength(text);
}

function pointAt(file: string, offset: number): LogPos {
  return { file_id: fileId(file), path: file, offset };
}

function saveResume(
  point: LogPos | null,
  extra: { match_id?: string | null; roster?: Roster } = {},
): void {
  journal.writeResume({
    log_pos: point,
    match_id: extra.match_id ?? null,
    roster: extra.roster?.toJSON() ?? {},
  });
}

function backup(name: string, text: string, mtime: number): string {
  const file = path.join(logDir, `SquadGame-backup-${name}.log`);
  fs.writeFileSync(file, text);
  fs.utimesSync(file, mtime, mtime);
  return file;
}

type Harness = {
  reader: LogResume;
  emitted: { event: string; message?: string }[];
  errors: unknown[];
  matches: MatchTracker;
  roster: Roster;
  calls: string[];
};

function harness(overrides: Partial<LogResumeOptions> = {}): Harness {
  const emitter = new EventEmitter();
  const emitted: Harness['emitted'] = [];
  const errors: unknown[] = [];
  const calls: string[] = [];
  const matches = new MatchTracker();
  const roster = new Roster();
  for (const event of ['ADMIN_BROADCAST', 'PLAYER_CONNECTED', 'NEW_GAME']) {
    emitter.on(event, (data: { message?: string }) =>
      emitted.push({ event, message: data.message }),
    );
  }
  const reader = new LogResume({
    logFilePath: logPath,
    journal,
    matches,
    roster,
    rounds: new RoundResults(),
    deriver: new DestructionDeriver(),
    emitter,
    client: {
      setLogCatchUpDone: (done) => calls.push(`caughtUp:${done}`),
    },
    onCaughtUp: () => calls.push('onCaughtUp'),
    onError: (error) => errors.push(error),
    now: () => NOW,
    pollMs: 5,
    quietMs: 5,
    ...overrides,
  });
  readers.push(reader);
  return { reader, emitted, errors, matches, roster, calls };
}

async function journaled(): Promise<BridgeEvent[]> {
  journal.flush();
  const events: BridgeEvent[] = [];
  for await (const chunk of journal.unsent(null, 1 << 20)) {
    events.push(...chunk);
  }
  return events;
}

function messages(events: BridgeEvent[]): string[] {
  return events.flatMap((event) =>
    event.event_type === 'ADMIN_BROADCAST' ? [event.data.message] : [],
  );
}

function ofType<T extends BridgeEvent['event_type']>(
  events: BridgeEvent[],
  type: T,
): Extract<BridgeEvent, { event_type: T }>[] {
  return events.filter(
    (event): event is Extract<BridgeEvent, { event_type: T }> =>
      event.event_type === type,
  );
}

describe('resuming in the same file', () => {
  it('reads only the lines after the resume point, once', async () => {
    const a = broadcast(1, 'a');
    const b = broadcast(2, 'b');
    fs.writeFileSync(logPath, a + b + broadcast(3, 'c'));
    saveResume(pointAt(logPath, size(a + b)));
    const h = harness();

    await h.reader.start();
    fs.appendFileSync(logPath, broadcast(4, 'd'));
    await h.reader.drainToEof();

    const events = await journaled();
    expect(messages(events)).toEqual(['c', 'd']);
    expect(h.errors).toEqual([]);
  });

  it('describes the start and the backfill', async () => {
    const a = broadcast(1, 'a');
    fs.writeFileSync(logPath, a + broadcast(2, 'b') + noise(3));
    saveResume(pointAt(logPath, size(a)));
    const h = harness();

    await h.reader.start();

    const events = await journaled();
    expect(ofType(events, 'BRIDGE_STARTED')[0].data).toEqual({
      resumed: true,
      resume_from: '2026-03-01T12:00:01.000Z',
    });
    expect(ofType(events, 'BRIDGE_BACKFILL')[0].data).toEqual({
      from: '2026-03-01T12:00:01.000Z',
      to: NOW.toISOString(),
      lines: 2,
      events: 1,
    });
    expect(ofType(events, 'BRIDGE_GAP')).toEqual([]);
    expect(events.map((event) => event.event_type)).toEqual([
      'BRIDGE_STARTED',
      'ADMIN_BROADCAST',
      'BRIDGE_BACKFILL',
    ]);
  });

  it('sends a backfill with no lines when nothing was missed', async () => {
    const a = broadcast(1, 'a');
    fs.writeFileSync(logPath, a);
    saveResume(pointAt(logPath, size(a)));
    const h = harness();

    await h.reader.start();

    const [backfill] = ofType(await journaled(), 'BRIDGE_BACKFILL');
    expect(backfill.data).toMatchObject({ lines: 0, events: 0 });
  });

  it('flags caught-up events and keeps them from the plugin emitter', async () => {
    const a = broadcast(1, 'a');
    fs.writeFileSync(logPath, a + broadcast(2, 'caught up'));
    saveResume(pointAt(logPath, size(a)));
    const h = harness();

    await h.reader.start();
    expect(h.emitted).toEqual([]);
    fs.appendFileSync(logPath, broadcast(3, 'live'));
    await h.reader.drainToEof();

    const [caught, live] = ofType(await journaled(), 'ADMIN_BROADCAST');
    expect(caught.ctx.backfill).toBe(true);
    expect(caught.event_at).toBe('2026-03-01T12:00:02.000Z');
    expect(live.ctx.backfill).toBe(false);
    expect(h.emitted).toEqual([{ event: 'ADMIN_BROADCAST', message: 'live' }]);
  });

  it('continues the match from resume.json and starts new ones on NEW_GAME', async () => {
    const a = broadcast(1, 'a');
    fs.writeFileSync(
      logPath,
      a + broadcast(2, 'before') + newGame(3) + broadcast(4, 'after'),
    );
    saveResume(pointAt(logPath, size(a)), { match_id: 'old-match' });
    const h = harness();

    await h.reader.start();

    const [before, after] = ofType(await journaled(), 'ADMIN_BROADCAST');
    expect(before.ctx.match_id).toBe('old-match');
    expect(after.ctx.match_id).not.toBeNull();
    expect(after.ctx.match_id).not.toBe('old-match');
  });

  it('reports the catch-up to the client and the caller in order', async () => {
    fs.writeFileSync(logPath, broadcast(1, 'a'));
    saveResume(pointAt(logPath, 0));
    const h = harness();

    await h.reader.start();

    expect(h.calls).toEqual(['caughtUp:false', 'caughtUp:true', 'onCaughtUp']);
  });

  it('makes the catch-up durable before it is reported', async () => {
    const a = broadcast(1, 'a');
    fs.writeFileSync(logPath, a + broadcast(2, 'b'));
    saveResume(pointAt(logPath, size(a)));
    let durable: unknown = 'never reported';
    const h = harness({
      client: {
        setLogCatchUpDone: (done) => {
          if (done) durable = journal.flushedThrough();
        },
      },
    });

    await h.reader.start();

    expect(durable).toEqual({ run: 1, seq: journal.lastSeq });
  });

  it('tells whether it continued at a resume point', async () => {
    const a = broadcast(1, 'a');
    fs.writeFileSync(logPath, a);
    const h = harness();
    expect(h.reader.resumed).toBeNull();

    saveResume(pointAt(logPath, size(a)));
    await h.reader.start();
    expect(h.reader.resumed).toBe(true);

    const fresh = harness();
    journal.writeResume({ log_pos: null, match_id: null, roster: {} });
    await fresh.reader.start();
    expect(fresh.reader.resumed).toBe(false);
  });

  it('reports a position that includes lines without events', async () => {
    const lines = broadcast(1, 'a') + noise(2);
    fs.writeFileSync(logPath, lines);
    saveResume(pointAt(logPath, 0));
    const h = harness();

    await h.reader.start();

    expect(h.reader.currentPos()).toMatchObject({
      path: logPath,
      offset: size(lines),
    });
  });
});

describe('rotation during downtime', () => {
  it('reads the rotated tail, newer files and the new log exactly once', async () => {
    const first = broadcast(1, 'm1');
    const oldTail = broadcast(2, 'm2') + broadcast(3, 'm3');
    fs.writeFileSync(logPath, first + oldTail);
    saveResume(pointAt(logPath, size(first)));
    const rotated = path.join(
      logDir,
      'SquadGame-backup-2026.03.01-12.10.00.log',
    );
    fs.renameSync(logPath, rotated);
    fs.utimesSync(rotated, 1_000, 1_000);
    backup(
      '2026.03.01-12.20.00',
      broadcast(4, 'm4') + broadcast(5, 'm5'),
      2_000,
    );
    fs.writeFileSync(logPath, broadcast(6, 'm6'));
    const h = harness();

    await h.reader.start();

    const events = await journaled();
    expect(messages(events)).toEqual(['m2', 'm3', 'm4', 'm5', 'm6']);
    expect(ofType(events, 'BRIDGE_STARTED')[0].data.resumed).toBe(true);
    expect(ofType(events, 'BRIDGE_GAP')).toEqual([]);
    expect(h.reader.currentPos()?.path).toBe(logPath);
  });

  it('finds the rotated file when it was only renamed', async () => {
    const first = broadcast(1, 'm1');
    fs.writeFileSync(logPath, first + broadcast(2, 'm2'));
    saveResume(pointAt(logPath, size(first)));
    fs.renameSync(logPath, path.join(logDir, 'SquadGame-backup-x.log'));
    fs.writeFileSync(logPath, broadcast(3, 'm3'));
    const h = harness();

    await h.reader.start();

    expect(messages(await journaled())).toEqual(['m2', 'm3']);
  });

  it('reports log_rotated_away when the point file is gone', async () => {
    const lost = path.join(logDir, 'SquadGame-backup-lost.log');
    fs.writeFileSync(lost, broadcast(1, 'lost'));
    const point = pointAt(lost, size(broadcast(1, 'lost')));
    fs.rmSync(lost);
    saveResume(point);
    fs.writeFileSync(logPath, broadcast(5, 'kept'));
    const h = harness();

    await h.reader.start();

    const events = await journaled();
    expect(ofType(events, 'BRIDGE_STARTED')[0].data).toEqual({
      resumed: false,
      resume_from: null,
    });
    expect(ofType(events, 'BRIDGE_GAP')[0].data).toEqual({
      from: null,
      to: '2026-03-01T12:00:05.000Z',
      reason: 'log_rotated_away',
    });
    expect(messages(events)).toEqual(['kept']);
  });
});

describe('damaged logs', () => {
  it('reports log_corrupted when the head of the file was rewritten', async () => {
    const a = broadcast(1, 'a');
    fs.writeFileSync(logPath, a + broadcast(2, 'b'));
    saveResume(pointAt(logPath, size(a)));
    fs.writeFileSync(logPath, broadcast(7, 'x') + broadcast(8, 'y'));
    const h = harness();

    await h.reader.start();

    const events = await journaled();
    expect(ofType(events, 'BRIDGE_GAP')[0].data.reason).toBe('log_corrupted');
    expect(ofType(events, 'BRIDGE_STARTED')[0].data.resumed).toBe(false);
    expect(messages(events)).toEqual(['x', 'y']);
  });

  it('reports log_corrupted when the file is shorter than the offset', async () => {
    const head = 'x'.repeat(4096);
    const a = `${stamp(1)}${head}\n`;
    fs.writeFileSync(logPath, a + broadcast(2, 'b'));
    saveResume(pointAt(logPath, size(a + broadcast(2, 'b'))));
    fs.truncateSync(logPath, size(a));
    const h = harness();

    await h.reader.start();

    const [gap] = ofType(await journaled(), 'BRIDGE_GAP');
    expect(gap.data.reason).toBe('log_corrupted');
  });

  it('starts at the end of the log without a resume point', async () => {
    const existing = broadcast(1, 'old');
    fs.writeFileSync(logPath, existing);
    const h = harness();

    await h.reader.start();
    fs.appendFileSync(logPath, broadcast(2, 'new'));
    await h.reader.drainToEof();

    const events = await journaled();
    expect(ofType(events, 'BRIDGE_GAP')[0].data).toEqual({
      from: null,
      to: NOW.toISOString(),
      reason: 'no_resume_point',
    });
    expect(ofType(events, 'BRIDGE_STARTED')[0].data.resumed).toBe(false);
    expect(messages(events)).toEqual(['new']);
    expect(h.emitted.map((e) => e.message)).toEqual(['new']);
  });
});

describe('lines already in the journal', () => {
  it('replays them only to rebuild the roster', async () => {
    const a = broadcast(1, 'a');
    const replayed = connected(2, 'BP_PC_7', 1) + broadcast(3, 'dup');
    const rest = broadcast(4, 'fresh');
    fs.writeFileSync(logPath, a + replayed + rest);
    saveResume(pointAt(logPath, size(a)));
    journal.append(
      channelEvent('BRIDGE_STARTED', { resumed: true, resume_from: null }, NOW),
      pointAt(logPath, size(a + replayed)),
    );
    const h = harness();

    await h.reader.start();

    expect(messages(await journaled())).toEqual(['fresh']);
    expect(h.emitted).toEqual([]);
    expect(h.roster.byController('BP_PC_7')).toMatchObject({
      steam_id: '76561198000000001',
    });
  });
});

describe('log entries', () => {
  it('joins continuation lines into one entry', async () => {
    const a = broadcast(1, 'a');
    const entry = `${stamp(2)}LogSquad: ADMIN COMMAND: Message broadcasted <line one\nline two> from RCON\n`;
    fs.writeFileSync(logPath, a + entry);
    saveResume(pointAt(logPath, size(a)));
    const h = harness();

    await h.reader.start();

    expect(messages(await journaled())).toEqual(['line one line two']);
    expect(h.reader.currentPos()?.offset).toBe(size(a + entry));
  });

  it('keeps a half-written line for the next read', async () => {
    const a = broadcast(1, 'a');
    fs.writeFileSync(logPath, a);
    saveResume(pointAt(logPath, size(a)));
    const h = harness();
    await h.reader.start();

    const next = broadcast(2, 'b');
    fs.appendFileSync(logPath, next.slice(0, 30));
    await h.reader.drainToEof();
    expect(h.emitted).toEqual([]);
    fs.appendFileSync(logPath, next.slice(30));
    await h.reader.drainToEof();

    expect(h.emitted.map((e) => e.message)).toEqual(['b']);
  });
});

describe('live tail', () => {
  it('follows a rotation without losing or repeating lines', async () => {
    const a = broadcast(1, 'a');
    fs.writeFileSync(logPath, a);
    saveResume(pointAt(logPath, size(a)));
    const h = harness();
    await h.reader.start();

    fs.appendFileSync(logPath, broadcast(2, 'before rotation'));
    fs.renameSync(logPath, path.join(logDir, 'SquadGame-backup-r.log'));
    fs.writeFileSync(logPath, broadcast(3, 'after rotation'));
    await h.reader.drainToEof();

    expect(h.emitted.map((e) => e.message)).toEqual([
      'before rotation',
      'after rotation',
    ]);
    expect(messages(await journaled())).toEqual([
      'before rotation',
      'after rotation',
    ]);
    expect(h.reader.currentPos()?.path).toBe(logPath);
  });

  it('picks up new lines on its own and completes the last entry when quiet', async () => {
    const a = broadcast(1, 'a');
    fs.writeFileSync(logPath, a);
    saveResume(pointAt(logPath, size(a)));
    const h = harness();
    await h.reader.start();

    fs.appendFileSync(logPath, broadcast(2, 'tailed'));

    await vi.waitFor(() =>
      expect(h.emitted.map((e) => e.message)).toEqual(['tailed']),
    );
  });

  it('waits for the log to appear', async () => {
    const h = harness();
    await h.reader.start();

    fs.writeFileSync(logPath, broadcast(1, 'first'));

    await vi.waitFor(() =>
      expect(h.emitted.map((e) => e.message)).toEqual(['first']),
    );
  });

  it('drainToEof completes an entry that is still open', async () => {
    const a = broadcast(1, 'a');
    fs.writeFileSync(logPath, a);
    saveResume(pointAt(logPath, size(a)));
    const h = harness({ pollMs: 3_600_000, quietMs: 3_600_000 });
    await h.reader.start();

    fs.appendFileSync(logPath, broadcast(2, 'last'));
    expect(h.emitted).toEqual([]);
    await h.reader.drainToEof();

    expect(h.emitted.map((e) => e.message)).toEqual(['last']);
  });

  it('reports failures of a line and carries on', async () => {
    const emitter = new EventEmitter();
    emitter.on('ADMIN_BROADCAST', () => {
      throw new Error('listener failed');
    });
    const a = broadcast(1, 'a');
    fs.writeFileSync(logPath, a);
    saveResume(pointAt(logPath, size(a)));
    const own = harness({ emitter });
    await own.reader.start();

    fs.appendFileSync(logPath, broadcast(2, 'b') + broadcast(3, 'c'));
    await own.reader.drainToEof();

    expect(own.errors).toHaveLength(2);
    expect(messages(await journaled())).toEqual(['b', 'c']);
  });
});
