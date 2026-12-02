import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  channelEvent,
  Journal,
  type JournalOptions,
  type LogPos,
  type ResumeState,
} from './journal';
import type { BridgeEvent, BridgeGapData } from './protocol';

const SERVER_ID = '0b6a7f0e-5d0a-4e0f-9a52-6a1d7c3f9b11';
const START = new Date('2026-01-01T00:00:00.000Z');

let root: string;
let journals: Journal[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rnsq-'));
  journals = [];
});

afterEach(() => {
  for (const journal of journals) journal.close();
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

const serverDir = () => path.join(root, SERVER_ID);

function open(options: Partial<JournalOptions> = {}): Journal {
  const journal = Journal.open({
    dir: root,
    serverId: SERVER_ID,
    flushIntervalMs: 3_600_000,
    ...options,
  });
  journals.push(journal);
  return journal;
}

function started() {
  return channelEvent(
    'BRIDGE_STARTED',
    { resumed: true, resume_from: null },
    new Date(),
  );
}

/** Appends an event one second after the previous one. */
function appendNext(journal: Journal, logPos: LogPos | null = null) {
  vi.setSystemTime(Date.now() + 1000);
  return journal.append(started(), logPos);
}

function pos(offset: number): LogPos {
  return {
    file_id: { ino: 7, head_len: 10, head_sha256: 'ab'.repeat(32) },
    path: '/logs/SquadGame.log',
    offset,
  };
}

function segmentFiles(): string[] {
  return fs
    .readdirSync(serverDir())
    .filter((name) => name.endsWith('.ndjson'))
    .sort();
}

function trashFiles(): string[] {
  return fs.readdirSync(path.join(serverDir(), 'trash'));
}

function lines(file: string): string[] {
  return fs.readFileSync(path.join(serverDir(), file), 'utf8').split('\n');
}

async function collect(
  journal: Journal,
  after: Parameters<Journal['unsent']>[0] = null,
  chunkBytes = 1 << 20,
): Promise<BridgeEvent[][]> {
  const chunks: BridgeEvent[][] = [];
  for await (const chunk of journal.unsent(after, chunkBytes)) {
    chunks.push(chunk);
  }
  return chunks;
}

function gapData(event: BridgeEvent): BridgeGapData {
  if (event.event_type !== 'BRIDGE_GAP') throw new Error('not a gap');
  return event.data;
}

describe('Journal', () => {
  it('starts every segment with a header line followed by one record per event', () => {
    const journal = open();
    journal.startRun(1);
    const event = journal.append(started(), pos(10));
    journal.flush();

    expect(segmentFiles()).toEqual(['1-000000000001.ndjson']);
    const [header, record, rest] = lines('1-000000000001.ndjson');
    expect(JSON.parse(header)).toEqual({ server_id: SERVER_ID, run: 1 });
    expect(JSON.parse(record)).toEqual({ event, log_pos: pos(10) });
    expect(rest).toBe('');
  });

  it('assigns increasing seq inside a run and restarts at 1 in a new run', () => {
    const journal = open();
    journal.startRun(4);
    const seqs = [1, 2, 3].map(() => journal.append(started(), null));
    expect(seqs.map((e) => [e.run, e.seq])).toEqual([
      [4, 1],
      [4, 2],
      [4, 3],
    ]);
    journal.flush();
    journal.ack({ run: 4, seq: 3 });
    journal.startRun(5);
    expect(journal.append(started(), null)).toMatchObject({ run: 5, seq: 1 });
  });

  it('refuses to append before a run is started', () => {
    expect(() => open().append(started(), null)).toThrow(/no active run/);
  });

  it('rejects a server id that is not a plain directory name', () => {
    for (const serverId of ['../x', 'a/b', '..', '']) {
      expect(() => Journal.open({ dir: root, serverId })).toThrow(/invalid/);
    }
  });

  it('flushes on the interval, fdatasyncs, and calls the flush hook', () => {
    const fdatasync = vi.spyOn(fs, 'fdatasyncSync');
    const onFlushed = vi.fn();
    const journal = open({ flushIntervalMs: 200, onFlushed });
    journal.startRun(1);
    fdatasync.mockClear();
    onFlushed.mockClear();

    journal.append(started(), null);
    vi.advanceTimersByTime(199);
    expect(fdatasync).not.toHaveBeenCalled();
    expect(journal.flushedThrough()).toBeNull();

    vi.advanceTimersByTime(1);
    expect(fdatasync).toHaveBeenCalledTimes(1);
    expect(onFlushed).toHaveBeenCalledTimes(1);
    expect(journal.flushedThrough()).toEqual({ run: 1, seq: 1 });

    vi.advanceTimersByTime(200);
    expect(fdatasync).toHaveBeenCalledTimes(1);
    expect(onFlushed).toHaveBeenCalledTimes(2);
  });

  it('notifies subscribers after a flush until they unsubscribe', () => {
    const journal = open({ flushIntervalMs: 3_600_000 });
    journal.startRun(1);
    const listener = vi.fn();
    const unsubscribe = journal.onFlushed(listener);

    journal.append(started(), null);
    journal.flush();
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    journal.flush();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('syncs the journal before renaming resume.json into place', () => {
    const order: string[] = [];
    const fdatasync = fs.fdatasyncSync;
    const rename = fs.renameSync;
    vi.spyOn(fs, 'fdatasyncSync').mockImplementation((fd) => {
      order.push('fdatasync');
      fdatasync(fd);
    });
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      order.push(`rename ${path.basename(String(to))}`);
      rename(from, to);
    });
    const journal = open();
    journal.startRun(1);
    journal.append(started(), pos(5));
    order.length = 0;

    const state: ResumeState = { log_pos: pos(9), match_id: null, roster: {} };
    journal.writeResume(state);

    expect(order).toEqual(['fdatasync', 'rename resume.json']);
    expect(journal.readResume()).toEqual(state);
  });

  it('reports when resume.json was written', () => {
    const journal = open();
    journal.startRun(1);
    expect(journal.resumeWrittenAt()).toBeNull();

    journal.writeResume({ log_pos: null, match_id: null, roster: {} });

    expect(journal.resumeWrittenAt()?.getTime()).toBe(
      fs.statSync(path.join(serverDir(), 'resume.json')).mtime.getTime(),
    );
  });

  it('never reports an event as durable before its fdatasync succeeds', () => {
    const journal = open();
    journal.startRun(1);
    journal.append(started(), null);
    expect(journal.flushedThrough()).toBeNull();

    const spy = vi.spyOn(fs, 'fdatasyncSync').mockImplementation(() => {
      throw new Error('disk failure');
    });
    expect(() => journal.flush()).toThrow('disk failure');
    expect(journal.flushedThrough()).toBeNull();

    spy.mockRestore();
    journal.flush();
    expect(journal.flushedThrough()).toEqual({ run: 1, seq: 1 });
  });

  it('hands failures of the periodic flush to onFlushError', () => {
    const onFlushError = vi.fn();
    const journal = open({ flushIntervalMs: 100, onFlushError });
    journal.startRun(1);
    journal.append(started(), null);
    const spy = vi.spyOn(fs, 'fdatasyncSync').mockImplementation(() => {
      throw new Error('disk failure');
    });
    vi.advanceTimersByTime(100);
    expect(onFlushError).toHaveBeenCalledWith(expect.any(Error));
    spy.mockRestore();
  });

  it('rolls to a new segment named after its first seq once segmentBytes is reached', () => {
    const journal = open({ segmentBytes: 700 });
    journal.startRun(1);
    for (let i = 0; i < 6; i++) appendNext(journal);
    journal.flush();

    const files = segmentFiles();
    expect(files.length).toBeGreaterThan(1);
    expect(files[0]).toBe('1-000000000001.ndjson');
    const second = files[1];
    const firstSeqOfSecond = Number(second.slice(2, 14));
    expect(JSON.parse(lines(second)[0])).toEqual({
      server_id: SERVER_ID,
      run: 1,
    });
    expect(JSON.parse(lines(second)[1]).event.seq).toBe(firstSeqOfSecond);
    for (const file of files) {
      expect(
        fs.statSync(path.join(serverDir(), file)).size,
      ).toBeLessThanOrEqual(700);
    }
  });

  it('deletes only fully acknowledged segments and keeps the newest one', () => {
    const journal = open({ segmentBytes: 700 });
    journal.startRun(1);
    for (let i = 0; i < 8; i++) appendNext(journal);
    journal.flush();
    const files = segmentFiles();
    expect(files.length).toBeGreaterThan(2);
    const secondFirstSeq = Number(files[1].slice(2, 14));

    journal.ack({ run: 1, seq: secondFirstSeq - 2 });
    expect(segmentFiles()).toEqual(files);

    journal.ack({ run: 1, seq: secondFirstSeq - 1 });
    expect(segmentFiles()).toEqual(files.slice(1));

    journal.ack({ run: 1, seq: 8 });
    expect(segmentFiles()).toEqual(files.slice(-1));
    expect(journal.acked).toEqual({ run: 1, seq: 8 });
  });

  it('ignores an acknowledgement older than the current one', () => {
    const journal = open();
    journal.startRun(1);
    for (let i = 0; i < 3; i++) appendNext(journal);
    journal.flush();
    journal.ack({ run: 1, seq: 3 });
    journal.ack({ run: 1, seq: 1 });
    expect(journal.acked).toEqual({ run: 1, seq: 3 });
  });

  it('drops the oldest segment on overflow and records a journal_overflow gap with its span', async () => {
    const journal = open({ segmentBytes: 700, maxBytes: 2000 });
    journal.startRun(1);
    const written: BridgeEvent[] = [];
    for (let i = 0; i < 20; i++) written.push(appendNext(journal));
    journal.flush();

    expect(segmentFiles()).not.toContain('1-000000000001.ndjson');
    const events = (await collect(journal)).flat();
    const gaps = events.filter((e) => e.event_type === 'BRIDGE_GAP');
    expect(gaps.length).toBeGreaterThan(0);
    expect(gaps.every((g) => gapData(g).reason === 'journal_overflow')).toBe(
      true,
    );
    expect(gapData(gaps[0]).from).toBe(written[0].event_at);

    const kept = new Set(events.map((e) => e.seq));
    const lost = written.filter((e) => !kept.has(e.seq));
    expect(lost.length).toBeGreaterThan(0);
    for (const event of lost) {
      expect(
        gaps.some((g) => {
          const { from, to } = gapData(g);
          return (
            from !== null && from <= event.event_at && event.event_at <= to
          );
        }),
      ).toBe(true);
    }
    const seqs = events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });

  it('prunes trash before touching live segments', () => {
    const journal = open({ segmentBytes: 700, maxBytes: 3000 });
    journal.startRun(1);
    for (let i = 0; i < 4; i++) appendNext(journal);
    journal.flush();
    journal.startRun(2);
    expect(trashFiles().length).toBeGreaterThan(0);

    for (let i = 0; i < 6; i++) appendNext(journal);
    journal.flush();
    expect(trashFiles()).toEqual([]);
    expect(segmentFiles().length).toBeGreaterThan(1);
  });

  it('moves a segment of another server to trash and never returns its events', async () => {
    const own = open();
    own.startRun(1);
    const event = own.append(started(), null);
    own.flush();
    own.close();

    const foreign = `${JSON.stringify({ server_id: 'other', run: 1 })}\n${JSON.stringify(
      { event: { ...event, seq: 50, run: 1 }, log_pos: null },
    )}\n`;
    fs.writeFileSync(path.join(serverDir(), '1-000000000050.ndjson'), foreign);

    const journal = open();
    expect(segmentFiles()).toEqual(['1-000000000001.ndjson']);
    expect(trashFiles()).toHaveLength(1);
    expect(trashFiles()[0]).toMatch(/1-000000000050\.ndjson$/);
    const events = (await collect(journal)).flat();
    expect(events.map((e) => e.seq)).toEqual([1]);
  });

  it('moves a segment without a readable header to trash', () => {
    fs.mkdirSync(serverDir(), { recursive: true });
    fs.writeFileSync(path.join(serverDir(), '1-000000000001.ndjson'), '{"ser');
    const journal = open();
    expect(segmentFiles()).toEqual([]);
    expect(trashFiles()).toHaveLength(1);
    expect(journal.localRun).toBeNull();
  });

  it('restores run, seq, acked and the last log position after a reopen', () => {
    const first = open();
    first.startRun(2);
    appendNext(first, pos(1));
    appendNext(first, pos(2));
    appendNext(first, null);
    first.flush();
    first.ack({ run: 2, seq: 1 });
    first.close();

    const journal = open();
    expect(journal.localRun).toBe(2);
    expect(journal.lastSeq).toBe(3);
    expect(journal.acked).toEqual({ run: 2, seq: 1 });
    expect(journal.lastLogPos()).toEqual(pos(2));
    expect(journal.flushedThrough()).toEqual({ run: 2, seq: 3 });
    expect(journal.append(started(), null)).toMatchObject({ run: 2, seq: 4 });
  });

  it('finds the last log position in an earlier segment when the newest has none', () => {
    const first = open({ segmentBytes: 700 });
    first.startRun(1);
    appendNext(first, pos(42));
    for (let i = 0; i < 5; i++) appendNext(first, null);
    first.flush();
    first.close();
    expect(segmentFiles().length).toBeGreaterThan(1);

    expect(open({ segmentBytes: 700 }).lastLogPos()).toEqual(pos(42));
  });

  it('ignores a torn last line and keeps appending cleanly', () => {
    const first = open();
    first.startRun(1);
    appendNext(first);
    appendNext(first);
    first.flush();
    first.close();
    const file = path.join(serverDir(), '1-000000000001.ndjson');
    fs.appendFileSync(file, '{"event":{"run":1,"se');

    const journal = open();
    expect(journal.lastSeq).toBe(2);
    expect(fs.readFileSync(file, 'utf8').endsWith('}\n')).toBe(true);
    appendNext(journal);
    journal.flush();
    journal.close();

    expect(open().lastSeq).toBe(3);
  });

  it('keeps the old resume.json when a crash happens between the temporary file and the rename', () => {
    const journal = open();
    journal.startRun(1);
    const before: ResumeState = { log_pos: pos(1), match_id: 'm1', roster: {} };
    journal.writeResume(before);

    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('crash');
    });
    const after: ResumeState = { log_pos: pos(2), match_id: 'm2', roster: {} };
    expect(() => journal.writeResume(after)).toThrow('crash');
    expect(journal.readResume()).toEqual(before);
    expect(fs.existsSync(path.join(serverDir(), 'resume.json.tmp'))).toBe(true);
    journal.close();

    const reopened = open();
    expect(reopened.readResume()).toEqual(before);
    expect(fs.existsSync(path.join(serverDir(), 'resume.json.tmp'))).toBe(
      false,
    );
  });

  it('treats a missing or corrupt resume.json as absent', () => {
    const journal = open();
    expect(journal.readResume()).toBeNull();
    const file = path.join(serverDir(), 'resume.json');
    fs.writeFileSync(file, '{"log_pos":');
    expect(journal.readResume()).toBeNull();
    fs.writeFileSync(file, '{"log_pos":1,"match_id":null,"roster":{}}');
    expect(journal.readResume()).toBeNull();
  });

  it('restores the roster written to resume.json', () => {
    const journal = open();
    const state: ResumeState = {
      log_pos: pos(3),
      match_id: 'match',
      roster: {
        Alice: { steam_id: '1', eos_id: null, team_id: 1, squad_id: 2 },
      },
    };
    journal.writeResume(state);
    expect(open().readResume()).toEqual(state);
  });

  it('writes a journal_lost gap as the first event of a new run when unacknowledged events are discarded', async () => {
    const journal = open();
    journal.startRun(1);
    appendNext(journal);
    const second = appendNext(journal);
    journal.flush();
    journal.ack({ run: 1, seq: 1 });

    const gap = journal.startRun(2);

    expect(gap).toMatchObject({ run: 2, seq: 1, event_type: 'BRIDGE_GAP' });
    expect(gap && gapData(gap)).toEqual({
      from: second.event_at,
      to: second.event_at,
      reason: 'journal_lost',
    });
    expect(trashFiles()).toHaveLength(1);
    journal.flush();
    const events = (await collect(journal)).flat();
    expect(events.map((e) => [e.run, e.seq])).toEqual([[2, 1]]);
  });

  it('starts a new run silently when everything was acknowledged or nothing exists', () => {
    const journal = open();
    expect(journal.startRun(1)).toBeNull();
    appendNext(journal);
    journal.flush();
    journal.ack({ run: 1, seq: 1 });
    expect(journal.startRun(2)).toBeNull();
    expect(journal.lastSeq).toBe(0);
    expect(journal.flushedThrough()).toBeNull();
  });

  it('reports unacknowledged events until the ack covers the newest one', () => {
    const journal = open();
    expect(journal.hasUnacked()).toBe(false);
    journal.startRun(1);
    expect(journal.hasUnacked()).toBe(false);
    appendNext(journal);
    appendNext(journal);
    expect(journal.hasUnacked()).toBe(true);
    journal.flush();
    journal.ack({ run: 1, seq: 1 });
    expect(journal.hasUnacked()).toBe(true);
    journal.ack({ run: 1, seq: 2 });
    expect(journal.hasUnacked()).toBe(false);
  });

  it('yields only durable events after the cursor, in chunks of the requested size', async () => {
    const journal = open();
    journal.startRun(1);
    for (let i = 0; i < 5; i++) appendNext(journal);
    expect(await collect(journal)).toEqual([]);
    journal.flush();
    appendNext(journal);

    const all = (await collect(journal)).flat();
    expect(all.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(
      (await collect(journal, { run: 1, seq: 2 })).flat().map((e) => e.seq),
    ).toEqual([3, 4, 5]);
    expect(await collect(journal, { run: 1, seq: 5 })).toEqual([]);
    expect(await collect(journal, { run: 0, seq: 99 })).toHaveLength(1);

    const single = await collect(journal, null, 1);
    expect(single.map((chunk) => chunk.length)).toEqual([1, 1, 1, 1, 1]);
  });
});
