import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type {
  TPlayerConnected,
  TPlayerDisconnected,
  TPlayerPossess,
} from 'squad-logs';
import { parseLine } from 'squad-logs';
import { EVENTS } from '../../constants';
import type { TPlayer } from '../../types';
import type { DestructionDeriver } from './derive';
import {
  logTime,
  toPendingEvents,
  type EnrichEnv,
  type EnrichSource,
  type PlayerInfo,
  type Roster,
  type RoundResults,
} from './enrich';
import {
  channelEvent,
  type Journal,
  type LogPos,
  type PendingEvent,
} from './journal';
import type { MatchTracker } from './match-tracker';
import type { GapReason } from './protocol';

const HEAD_BYTES = 4096;
const READ_CHUNK_BYTES = 256 * 1024;
const YIELD_EVERY_BYTES = 1024 * 1024;
const TIME_SCAN_BYTES = 64 * 1024;
const DEFAULT_POLL_MS = 1000;
const DEFAULT_QUIET_MS = 1000;
const BACKUP_NAME = /^SquadGame-backup-.*\.log$/;
const ENTRY_START = /\[\d{4}\.\d{2}\.\d{2}-\d{2}\.\d{2}\.\d{2}:\d{3}\]/;
const LOG_TIMESTAMP = /\[(\d{4}\.\d{2}\.\d{2}-\d{2}\.\d{2}\.\d{2}:\d{3})\]/g;

/** Identity of a log file that survives a rename. */
export type FileId = LogPos['file_id'];

function idOfFd(fd: number): FileId {
  const stat = fs.fstatSync(fd);
  const headLen = Math.min(HEAD_BYTES, stat.size);
  return {
    ino: stat.ino,
    head_len: headLen,
    head_sha256: hashHead(fd, headLen),
  };
}

function hashHead(fd: number, length: number): string {
  const head = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const n = fs.readSync(fd, head, read, length - read, read);
    if (n === 0) break;
    read += n;
  }
  return createHash('sha256').update(head.subarray(0, read)).digest('hex');
}

/** Identity of the file at `filePath`, taken from its first bytes now. */
export function fileId(filePath: string): FileId {
  const fd = fs.openSync(filePath, 'r');
  try {
    return idOfFd(fd);
  } finally {
    fs.closeSync(fd);
  }
}

type Match = 'same' | 'other' | 'altered';

/**
 * Compares the file at `filePath` with a stored identity: another inode is
 * `other`; the same inode whose first bytes differ, or that is shorter than
 * the stored head, is `altered`.
 */
function compareFile(filePath: string, id: FileId): Match {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (stat.ino !== id.ino) return 'other';
    if (stat.size < id.head_len) return 'altered';
    return hashHead(fd, id.head_len) === id.head_sha256 ? 'same' : 'altered';
  } finally {
    fs.closeSync(fd);
  }
}

function statOrNull(filePath: string): fs.Stats | null {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

/**
 * Time of the last log timestamp before `offset` (`before`) or of the first
 * one at or after it, looking at most 64 KiB away.
 */
function timestampNear(
  filePath: string,
  offset: number,
  side: 'before' | 'after',
): Date | null {
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch {
    return null;
  }
  try {
    const start =
      side === 'before' ? Math.max(0, offset - TIME_SCAN_BYTES) : offset;
    const length = side === 'before' ? offset - start : TIME_SCAN_BYTES;
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, start);
    const text = buffer.subarray(0, read).toString('utf8');
    const stamps = [...text.matchAll(LOG_TIMESTAMP)];
    const stamp = side === 'before' ? stamps[stamps.length - 1] : stamps[0];
    return stamp ? logTime(stamp[1], new Date(NaN)) : null;
  } finally {
    fs.closeSync(fd);
  }
}

type Segment = {
  path: string;
  from: number;
  /** Stored identity when the file is the one a resume point names. */
  id: FileId | null;
  /** `true` for files before the journal position, a number for its file. */
  silentUntil: number | 'all' | null;
};

type Plan = {
  segments: Segment[];
  gap: GapReason | null;
  resumeFrom: Date | null;
  position: LogPos | null;
};

type OpenFile = {
  path: string;
  fd: number;
  ino: number;
  id: FileId | null;
  /** Offset after the last complete line. */
  offset: number;
  /** Bytes after `offset` that do not end in a newline yet. */
  carry: Buffer;
  silentUntil: number | 'all' | null;
};

type Entry = { text: string; file: OpenFile; end: number; lines: number };

/** Collects what `parseLine` emits instead of delivering it. */
class Collector extends EventEmitter {
  readonly sources: EnrichSource[] = [];

  override emit(event: string | symbol, ...args: unknown[]): boolean {
    this.sources.push({ event: String(event), data: args[0] });
    return true;
  }
}

/** Dependencies and tuning of {@link LogResume}. */
export type LogResumeOptions = {
  /** The live `SquadGame.log`; rotated files sit next to it. */
  logFilePath: string;
  journal: Journal;
  matches: MatchTracker;
  roster: Roster;
  rounds: RoundResults;
  /** Turns the mapped events of one entry into the events to journal. */
  deriver: Pick<DestructionDeriver, 'apply'>;
  /** Receives the parsed events of live lines only, never caught-up ones. */
  emitter: EventEmitter;
  /** Told when the catch-up starts and ends, so batches carry `caught_up`. */
  client?: { setLogCatchUpDone(done: boolean): void };
  /** Called once the catch-up is over and the reader tails the live log. */
  onCaughtUp?: () => void;
  /** Receives errors of single lines and of the live tail. */
  onError: (error: unknown) => void;
  now?: () => Date;
  /** Interval of the polling fallback of the live tail. */
  pollMs?: number;
  /** Silence after which the last multi-line entry counts as complete. */
  quietMs?: number;
};

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function rosterPlayer(info: PlayerInfo | null): TPlayer {
  return {
    name: info?.name ?? '',
    eosID: info?.eos_id ?? '',
    steamID: info?.steam_id ?? '',
    teamID: info?.team_id == null ? '' : String(info.team_id),
    squadID: info?.squad_id == null ? null : String(info.squad_id),
    role: info?.kit ?? '',
    isLeader: false,
    playerController: info?.controller ?? undefined,
    possess: info?.pawn ?? undefined,
  };
}

/**
 * Reads `SquadGame.log` for the bridge. After a restart it continues at the
 * line after the last one the previous run read, so every line is handled
 * exactly once, including across a log rotation; then it tails the live log.
 *
 * Whole log entries (a timestamped line plus its continuation lines) go to
 * `squad-logs`' `parseLine`. Each entry's events are mapped, extended with
 * derived events and appended to the journal together with the position of
 * the entry's end. Events read while catching up carry `ctx.backfill`, take
 * the time of their line and are not given to the plugin emitter.
 */
export class LogResume {
  private readonly options: LogResumeOptions;
  private readonly logDir: string;
  private readonly now: () => Date;
  private active: OpenFile | null = null;
  private pending: Entry | null = null;
  private position: LogPos | null = null;
  private catchingUp = false;
  private resumedFromPoint: boolean | null = null;
  private backfillLines = 0;
  private backfillEvents = 0;
  private lastDataAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private watcher: fs.FSWatcher | null = null;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(options: LogResumeOptions) {
    this.options = options;
    this.logDir = path.dirname(options.logFilePath);
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Position after the last entry handled, including entries that produced
   * no event; this is what `resume.json` stores. `null` before anything was
   * read.
   */
  currentPos(): LogPos | null {
    return this.position;
  }

  /**
   * Whether the last {@link LogResume.start} continued at a usable resume
   * point; `null` before it.
   */
  get resumed(): boolean | null {
    return this.resumedFromPoint;
  }

  /**
   * Reads the log from the resume point, emits `BRIDGE_STARTED`, any
   * `BRIDGE_GAP` and `BRIDGE_BACKFILL`, then tails the live log.
   */
  async start(): Promise<void> {
    const { journal, client } = this.options;
    client?.setLogCatchUpDone(false);
    const resume = journal.readResume();
    if (resume) {
      this.options.matches.restore(resume.match_id);
      this.options.roster.load(resume.roster);
    }
    const plan = this.plan(resume?.log_pos ?? null);
    this.position = plan.position;
    this.resumedFromPoint = plan.gap === null;
    const startedAt = this.now();

    journal.append(
      channelEvent(
        'BRIDGE_STARTED',
        {
          resumed: plan.gap === null,
          resume_from: plan.resumeFrom?.toISOString() ?? null,
        },
        startedAt,
      ),
      null,
    );
    const firstSegment = plan.segments[0];
    const firstLine = firstSegment
      ? timestampNear(firstSegment.path, firstSegment.from, 'after')
      : null;
    if (plan.gap) {
      journal.append(
        channelEvent(
          'BRIDGE_GAP',
          {
            from: null,
            to: (firstLine ?? startedAt).toISOString(),
            reason: plan.gap,
          },
          startedAt,
        ),
        null,
      );
    }

    this.catchingUp = true;
    await this.exclusive(async () => {
      for (const segment of plan.segments) {
        await this.catchUp(segment);
      }
      this.flushPending();
    });
    this.catchingUp = false;

    const finished = this.now();
    journal.append(
      channelEvent(
        'BRIDGE_BACKFILL',
        {
          from: (plan.resumeFrom ?? firstLine ?? startedAt).toISOString(),
          to: finished.toISOString(),
          lines: this.backfillLines,
          events: this.backfillEvents,
        },
        finished,
      ),
      null,
    );
    // Everything read so far must be durable first: a batch that closes the
    // catch-up carries only durable events.
    journal.flush();
    client?.setLogCatchUpDone(true);
    this.options.onCaughtUp?.();
    this.startTail();
  }

  /**
   * Reads everything that is in the log now, follows a rotation if one
   * happened and handles the last, possibly unfinished, entry. Used before a
   * shutdown so `resume.json` ends at the last line written.
   */
  drainToEof(): Promise<void> {
    return this.exclusive(async () => {
      await this.pump();
      this.flushPending();
    });
  }

  /** Stops tailing and releases the files. Does not read further. */
  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.watcher?.close();
    this.watcher = null;
    if (this.active) this.closeFile(this.active);
    this.active = null;
  }

  private exclusive(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private plan(point: LogPos | null): Plan {
    const { logFilePath, journal } = this.options;
    const current = statOrNull(logFilePath);
    if (!point) {
      if (!current) {
        return {
          segments: [],
          gap: 'no_resume_point',
          resumeFrom: null,
          position: null,
        };
      }
      const id = fileId(logFilePath);
      return {
        segments: [
          { path: logFilePath, from: current.size, id, silentUntil: null },
        ],
        gap: 'no_resume_point',
        resumeFrom: null,
        position: { file_id: id, path: logFilePath, offset: current.size },
      };
    }

    const backups = this.backups();
    const located = this.locate(point, current, backups);
    if (typeof located !== 'string') {
      const from = located.segments[0];
      return {
        segments: this.markSilent(located.segments, journal.lastLogPos()),
        gap: null,
        resumeFrom: timestampNear(from.path, point.offset, 'before'),
        position: point,
      };
    }

    const since = journal.resumeWrittenAt()?.getTime() ?? 0;
    const segments: Segment[] = backups
      .filter((backup) => backup.mtimeMs >= since)
      .map((backup) => ({
        path: backup.path,
        from: 0,
        id: null,
        silentUntil: null,
      }));
    if (current) {
      segments.push({
        path: logFilePath,
        from: 0,
        id: null,
        silentUntil: null,
      });
    }
    return { segments, gap: located, resumeFrom: null, position: null };
  }

  /**
   * Finds the files that hold the lines after `point`: the file itself from
   * its offset, every rotated file written after it and the live log. Gives
   * the reason instead when the point cannot be used.
   */
  private locate(
    point: LogPos,
    current: fs.Stats | null,
    backups: { path: string; ino: number; size: number; mtimeMs: number }[],
  ): { segments: Segment[] } | 'log_rotated_away' | 'log_corrupted' {
    const { logFilePath } = this.options;
    const live: Segment[] = current
      ? [{ path: logFilePath, from: 0, id: null, silentUntil: null }]
      : [];
    const at = (filePath: string): Segment => ({
      path: filePath,
      from: point.offset,
      id: point.file_id,
      silentUntil: null,
    });

    if (current && current.ino === point.file_id.ino) {
      if (compareFile(logFilePath, point.file_id) !== 'same')
        return 'log_corrupted';
      return current.size >= point.offset
        ? { segments: [at(logFilePath)] }
        : 'log_corrupted';
    }
    const index = backups.findIndex(
      (backup) => backup.ino === point.file_id.ino,
    );
    if (index === -1) return 'log_rotated_away';
    const backup = backups[index];
    if (
      compareFile(backup.path, point.file_id) !== 'same' ||
      backup.size < point.offset
    ) {
      return 'log_corrupted';
    }
    const newer = backups.slice(index + 1).map(
      (file): Segment => ({
        path: file.path,
        from: 0,
        id: null,
        silentUntil: null,
      }),
    );
    return { segments: [at(backup.path), ...newer, ...live] };
  }

  /**
   * Lines up to the journal's position were already journaled, so they are
   * only replayed to rebuild the roster.
   */
  private markSilent(segments: Segment[], journaled: LogPos | null): Segment[] {
    if (!journaled) return segments;
    const index = segments.findIndex(
      (segment) => compareFile(segment.path, journaled.file_id) === 'same',
    );
    if (index === -1) return segments;
    return segments.map((segment, i) => ({
      ...segment,
      silentUntil: i < index ? 'all' : i === index ? journaled.offset : null,
    }));
  }

  private backups() {
    let names: string[];
    try {
      names = fs.readdirSync(this.logDir);
    } catch {
      return [];
    }
    const files = [];
    for (const name of names.filter((n) => BACKUP_NAME.test(n))) {
      const file = path.join(this.logDir, name);
      const stat = statOrNull(file);
      if (stat?.isFile()) {
        files.push({
          path: file,
          ino: stat.ino,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      }
    }
    return files.sort(
      (a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path),
    );
  }

  private open(segment: Segment): OpenFile | null {
    let fd: number;
    try {
      fd = fs.openSync(segment.path, 'r');
    } catch {
      return null;
    }
    return {
      path: segment.path,
      fd,
      ino: fs.fstatSync(fd).ino,
      id: segment.id,
      offset: segment.from,
      carry: Buffer.alloc(0),
      silentUntil: segment.silentUntil,
    };
  }

  private closeFile(file: OpenFile): void {
    try {
      fs.closeSync(file.fd);
    } catch {
      // already closed
    }
  }

  private async catchUp(segment: Segment): Promise<void> {
    const file = this.open(segment);
    if (!file) return;
    await this.readAll(file);
    if (segment.path === this.options.logFilePath) {
      this.active = file;
    } else {
      this.flushPending();
      this.closeFile(file);
    }
  }

  private async readAll(file: OpenFile): Promise<void> {
    const buffer = Buffer.alloc(READ_CHUNK_BYTES);
    let sinceYield = 0;
    for (;;) {
      const read = fs.readSync(
        file.fd,
        buffer,
        0,
        buffer.length,
        file.offset + file.carry.length,
      );
      if (read === 0) return;
      this.lastDataAt = Date.now();
      this.consume(file, Buffer.concat([file.carry, buffer.subarray(0, read)]));
      sinceYield += read;
      if (sinceYield >= YIELD_EVERY_BYTES) {
        sinceYield = 0;
        await yieldToEventLoop();
      }
    }
  }

  /** Splits `data` into lines; the unfinished tail stays in `file.carry`. */
  private consume(file: OpenFile, data: Buffer): void {
    let start = 0;
    for (;;) {
      const newline = data.indexOf(0x0a, start);
      if (newline === -1) break;
      let line = data.toString('utf8', start, newline);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      file.offset += newline + 1 - start;
      start = newline + 1;
      this.feedLine(file, line);
    }
    file.carry = data.subarray(start);
  }

  private feedLine(file: OpenFile, line: string): void {
    const pending = this.pending;
    if (ENTRY_START.test(line)) {
      this.flushPending();
      this.pending = { text: line, file, end: file.offset, lines: 1 };
    } else if (pending && pending.file === file) {
      if (line !== '') pending.text += ` ${line}`;
      pending.end = file.offset;
      pending.lines += 1;
    } else if (line !== '') {
      this.flushPending();
      this.pending = { text: line, file, end: file.offset, lines: 1 };
    }
  }

  private flushPending(): void {
    const entry = this.pending;
    if (!entry) return;
    this.pending = null;
    try {
      this.settle(entry);
    } catch (error) {
      this.options.onError(error);
    }
  }

  private settle(entry: Entry): void {
    const { file, end } = entry;
    file.id ??= idOfFd(file.fd);
    this.position = { file_id: file.id, path: file.path, offset: end };
    const silent =
      file.silentUntil === 'all' ||
      (file.silentUntil !== null && end <= file.silentUntil);

    const collector = new Collector();
    parseLine(entry.text, collector);
    if (this.catchingUp) this.rebuildRoster(collector.sources);
    if (silent) return;

    const { matches, roster, rounds, deriver, journal, emitter } = this.options;
    const env: EnrichEnv = {
      matches,
      roster,
      rounds,
      backfill: this.catchingUp,
      now: this.now(),
    };
    const events: PendingEvent[] = deriver.apply(
      collector.sources.flatMap((source) => toPendingEvents(source, env)),
    );
    for (const event of events) journal.append(event, this.position);
    if (this.catchingUp) {
      this.backfillLines += entry.lines;
      this.backfillEvents += events.length;
      return;
    }
    for (const source of collector.sources) {
      emitter.emit(source.event, source.data);
    }
  }

  /**
   * Keeps the roster in step with connections read while catching up, since
   * the core's player list is not refreshed for lines read after the fact.
   */
  private rebuildRoster(sources: readonly EnrichSource[]): void {
    const { roster } = this.options;
    for (const { event, data } of sources) {
      if (event === EVENTS.PLAYER_CONNECTED) {
        const d = data as TPlayerConnected;
        const known = roster.byIds(d.steamID, d.eosID);
        roster.upsert({
          ...rosterPlayer(known),
          eosID: d.eosID,
          steamID: d.steamID,
          playerController: d.playerController,
        });
      } else if (event === EVENTS.PLAYER_DISCONNECTED) {
        roster.remove(null, (data as TPlayerDisconnected).eosID);
      } else if (event === EVENTS.PLAYER_POSSESS) {
        const d = data as TPlayerPossess;
        const known = roster.byIds(d.steamID, d.eosID);
        roster.upsert({
          ...rosterPlayer(known),
          name: d.name,
          eosID: d.eosID,
          steamID: d.steamID,
          possess: d.possessClassname,
        });
      }
    }
  }

  private startTail(): void {
    if (this.closed) return;
    const tick = () => {
      void this.exclusive(() => this.pump(true)).catch(this.options.onError);
    };
    this.timer = setInterval(tick, this.options.pollMs ?? DEFAULT_POLL_MS);
    this.timer.unref();
    try {
      this.watcher = fs.watch(this.logDir, tick);
      this.watcher.on('error', () => this.watcher?.close());
    } catch {
      // polling alone is enough
    }
  }

  /**
   * Reads the active file to its end, then follows a new inode at the log's
   * path: the old file is drained first so no line is lost to the rotation.
   */
  private async pump(quietFlush = false): Promise<void> {
    if (this.closed) return;
    const { logFilePath } = this.options;
    const active = this.active;
    if (active) await this.readAll(active);
    const stat = statOrNull(logFilePath);
    if (stat && (!active || stat.ino !== active.ino)) {
      this.flushPending();
      if (active) this.closeFile(active);
      this.active = this.open({
        path: logFilePath,
        from: 0,
        id: null,
        silentUntil: null,
      });
      if (this.active) await this.readAll(this.active);
    } else if (active && stat && stat.size < active.offset) {
      active.offset = 0;
      active.carry = Buffer.alloc(0);
      active.id = null;
      this.flushPending();
      await this.readAll(active);
    }
    if (
      quietFlush &&
      this.pending &&
      Date.now() - this.lastDataAt >= (this.options.quietMs ?? DEFAULT_QUIET_MS)
    ) {
      this.flushPending();
    }
  }
}
