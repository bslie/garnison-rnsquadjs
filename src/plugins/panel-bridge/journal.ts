import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type {
  BridgeEvent,
  BridgeGapData,
  Cursor,
  EventData,
  EventType,
} from './protocol';

const DEFAULT_SEGMENT_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024 * 1024;
const DEFAULT_FLUSH_INTERVAL_MS = 200;
const HEADER_READ_BYTES = 4096;
const SEGMENT_NAME = /^(\d+)-(\d+)\.ndjson$/;
const ACKED_FILE = 'acked.json';
const RESUME_FILE = 'resume.json';
const TRASH_DIR = 'trash';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/** An event before the journal assigns its `(run, seq)`. */
export type PendingEvent = DistributiveOmit<BridgeEvent, 'run' | 'seq'>;

/**
 * Position of a log line in `SquadGame.log`. Stored in the journal and in
 * `resume.json` only; it is never sent to the panel.
 */
export type LogPos = {
  file_id: { ino: number; head_len: number; head_sha256: string };
  path: string;
  offset: number;
};

/** Roster entry restored from `resume.json`. */
export type RosterEntry = {
  steam_id: string | null;
  eos_id: string | null;
  team_id: number | null;
  squad_id: number | null;
};

/** State persisted in `resume.json` after each journal flush. */
export type ResumeState = {
  log_pos: LogPos | null;
  match_id: string | null;
  roster: Record<string, RosterEntry>;
};

type JournalRecord = { event: BridgeEvent; log_pos: LogPos | null };

const logPosSchema = z.object({
  file_id: z.object({
    ino: z.number(),
    head_len: z.number(),
    head_sha256: z.string(),
  }),
  path: z.string(),
  offset: z.number(),
});

const cursorSchema = z.object({
  run: z.number().int().nonnegative(),
  seq: z.number().int().nonnegative(),
});

const resumeSchema = z.object({
  log_pos: logPosSchema.nullable(),
  match_id: z.string().nullable(),
  roster: z.record(
    z.object({
      steam_id: z.string().nullable(),
      eos_id: z.string().nullable(),
      team_id: z.number().nullable(),
      squad_id: z.number().nullable(),
    }),
  ),
});

const headerSchema = z.object({
  server_id: z.string(),
  run: z.number().int().nonnegative(),
});

/** Options of {@link Journal.open}. */
export type JournalOptions = {
  /** Root journal directory; the server's files live in `<dir>/<serverId>`. */
  dir: string;
  serverId: string;
  /** Size at which a new segment is started. */
  segmentBytes?: number;
  /** Size limit of live segments plus trash. */
  maxBytes?: number;
  flushIntervalMs?: number;
  now?: () => Date;
  /** Called after every flush, once all appended events are durable. */
  onFlushed?: () => void;
  /**
   * Receives errors of the periodic flush. Without it they are rethrown from
   * the timer, which stops the process.
   */
  onFlushError?: (error: unknown) => void;
};

type ResolvedOptions = Required<
  Pick<
    JournalOptions,
    'dir' | 'serverId' | 'segmentBytes' | 'maxBytes' | 'flushIntervalMs' | 'now'
  >
> &
  Pick<JournalOptions, 'onFlushed' | 'onFlushError'>;

type Segment = {
  name: string;
  run: number;
  firstSeq: number;
  lastSeq: number;
  /** Bytes the file holds once pending lines are written. */
  bytes: number;
  pending: string[];
  fd: number | null;
  onDisk: boolean;
};

type GapSpan = Pick<BridgeGapData, 'from' | 'to'>;

/** Union of two spans; an unknown start (`null`) stays unknown. */
function mergeSpans(a: GapSpan, b: GapSpan): GapSpan {
  return {
    from:
      a.from === null || b.from === null
        ? null
        : a.from < b.from
          ? a.from
          : b.from,
    to: a.to > b.to ? a.to : b.to,
  };
}

type TrashEntry = { name: string; bytes: number };

/** Orders cursors lexicographically by `(run, seq)`. */
export function compareCursor(a: Cursor, b: Cursor): number {
  return a.run !== b.run ? a.run - b.run : a.seq - b.seq;
}

/**
 * Builds a channel or host event (`BRIDGE_*`, `SERVER_*`) that has no match,
 * player or participants.
 */
export function channelEvent<T extends EventType>(
  type: T,
  data: Extract<EventData, { event_type: T }>['data'],
  now: Date,
): PendingEvent {
  return {
    event_at: now.toISOString(),
    ctx: {
      match_id: null,
      steam_id: null,
      eos_id: null,
      team_id: null,
      squad_id: null,
      participants: [],
      teamkill: null,
      by: null,
      backfill: false,
    },
    ip: null,
    event_type: type,
    data,
  } as PendingEvent;
}

function segmentName(run: number, firstSeq: number): string {
  return `${run}-${String(firstSeq).padStart(12, '0')}.ndjson`;
}

function syncDirectory(dir: string): void {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writeAll(fd: number, data: Buffer): void {
  let written = 0;
  while (written < data.length) {
    written += fs.writeSync(fd, data, written);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is JournalRecord {
  if (typeof value !== 'object' || value === null) return false;
  const { event } = value as { event?: Partial<BridgeEvent> };
  return (
    typeof event === 'object' &&
    event !== null &&
    Number.isInteger(event.run) &&
    Number.isInteger(event.seq) &&
    'log_pos' in value
  );
}

/**
 * Splits segment text into the header and the records of its valid prefix.
 * A torn last line, or anything after an unparsable line, is dropped.
 * `validBytes` is the length of the valid prefix.
 */
function parseSegment(text: string): {
  header: z.infer<typeof headerSchema> | null;
  records: JournalRecord[];
  validBytes: number;
} {
  const lines = text.split('\n');
  lines.pop();
  let header: z.infer<typeof headerSchema> | null = null;
  const records: JournalRecord[] = [];
  let validBytes = 0;
  for (const [index, line] of lines.entries()) {
    const value = parseJson(line);
    if (index === 0) {
      const parsed = headerSchema.safeParse(value);
      if (!parsed.success) break;
      header = parsed.data;
    } else if (isRecord(value)) {
      records.push(value);
    } else {
      break;
    }
    validBytes += Buffer.byteLength(line) + 1;
  }
  return { header, records, validBytes };
}

function readHeader(file: string): z.infer<typeof headerSchema> | null {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(HEADER_READ_BYTES);
    const read = fs.readSync(fd, buf, 0, HEADER_READ_BYTES, 0);
    const end = buf.subarray(0, read).indexOf('\n');
    if (end < 0) return null;
    const parsed = headerSchema.safeParse(
      parseJson(buf.subarray(0, end).toString()),
    );
    return parsed.success ? parsed.data : null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Durable per-server event journal.
 *
 * Events are appended to NDJSON segments and become durable on `flush()`;
 * only durable events may be sent, so a crash can never reuse a sequence
 * number the panel has already seen. All file operations are synchronous: the
 * volume is small and ordering of write, fdatasync and rename must be exact.
 */
export class Journal {
  private readonly serverDir: string;
  private readonly trashDir: string;
  private readonly segments: Segment[] = [];
  private readonly trash: TrashEntry[] = [];
  private run: number | null = null;
  private seq = 0;
  private ackedCursor: Cursor | null = null;
  private durable: Cursor | null = null;
  private readonly flushListeners = new Set<() => void>();
  private logPos: LogPos | null = null;
  private timer: NodeJS.Timeout | null = null;

  private constructor(private readonly options: ResolvedOptions) {
    this.serverDir = path.join(options.dir, options.serverId);
    this.trashDir = path.join(this.serverDir, TRASH_DIR);
  }

  /**
   * Opens the journal of one server, creating its directory if needed, and
   * starts the periodic flush.
   *
   * Segments with another `server_id` or an unreadable header are moved to
   * `trash/`. A torn last line is cut off. Throws if `serverId` is not a
   * plain directory name.
   */
  static open(options: JournalOptions): Journal {
    if (!/^[\w.-]+$/.test(options.serverId) || /^\.+$/.test(options.serverId)) {
      throw new Error(`invalid server id for the journal: ${options.serverId}`);
    }
    const journal = new Journal({
      ...options,
      segmentBytes: options.segmentBytes ?? DEFAULT_SEGMENT_BYTES,
      maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
      flushIntervalMs: options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS,
      now: options.now ?? (() => new Date()),
    });
    journal.load();
    journal.timer = setInterval(() => {
      try {
        journal.flush();
      } catch (error) {
        if (!journal.options.onFlushError) throw error;
        journal.options.onFlushError(error);
      }
    }, journal.options.flushIntervalMs);
    journal.timer.unref();
    return journal;
  }

  /** `run` of the newest segment, or `null` when the journal is empty. */
  get localRun(): number | null {
    return this.run;
  }

  /** Last assigned `seq` of the current run, `0` if none. */
  get lastSeq(): number {
    return this.seq;
  }

  /** Last cursor the panel acknowledged. */
  get acked(): Cursor | null {
    return this.ackedCursor;
  }

  /** Whether any journaled event is newer than the acknowledged cursor. */
  hasUnacked(): boolean {
    return this.segments.some(
      (segment) =>
        segment.lastSeq >= segment.firstSeq && !this.isAcked(segment),
    );
  }

  /** Log position of the newest record that has one. */
  lastLogPos(): LogPos | null {
    return this.logPos;
  }

  /** Newest cursor that is durable on disk; only these may be sent. */
  flushedThrough(): Cursor | null {
    return this.durable;
  }

  /** Reads `resume.json`; a missing or corrupt file yields `null`. */
  readResume(): ResumeState | null {
    try {
      const parsed = resumeSchema.safeParse(
        parseJson(
          fs.readFileSync(path.join(this.serverDir, RESUME_FILE), 'utf8'),
        ),
      );
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /** Time `resume.json` was last written; `null` when there is none. */
  resumeWrittenAt(): Date | null {
    try {
      return fs.statSync(path.join(this.serverDir, RESUME_FILE)).mtime;
    } catch {
      return null;
    }
  }

  /**
   * Starts a new run and moves the old segments to `trash/`. When they held
   * unacknowledged events, the first event of the new run is a `BRIDGE_GAP`
   * with reason `journal_lost`, which is returned.
   */
  startRun(run: number): BridgeEvent | null {
    this.flush();
    const lost = this.unackedSpan(this.segments);
    for (const segment of this.segments.splice(0)) {
      this.moveToTrash(segment);
    }
    this.run = run;
    this.seq = 0;
    this.durable = null;
    if (!lost) return null;
    return this.write(
      channelEvent(
        'BRIDGE_GAP',
        { ...lost, reason: 'journal_lost' },
        this.options.now(),
      ),
      null,
    );
  }

  /**
   * Assigns the next `(run, seq)` to the event and buffers it until the next
   * flush. When the size limit forces old segments out, a `BRIDGE_GAP` with
   * reason `journal_overflow` follows the event. Throws if no run is active.
   */
  append(event: PendingEvent, logPos: LogPos | null): BridgeEvent {
    if (this.run === null) throw new Error('journal has no active run');
    const dropped = this.makeRoom(
      Buffer.byteLength(JSON.stringify(event)) + 64,
    );
    const stored = this.write(event, logPos);
    if (dropped) {
      this.write(
        channelEvent(
          'BRIDGE_GAP',
          { ...dropped, reason: 'journal_overflow' },
          this.options.now(),
        ),
        null,
      );
    }
    return stored;
  }

  /**
   * Writes buffered lines, fdatasyncs every touched segment and makes the
   * appended events durable, then calls `onFlushed`.
   */
  flush(): void {
    let created = false;
    const tail = this.segments[this.segments.length - 1];
    for (const segment of this.segments) {
      if (segment.pending.length > 0) {
        if (segment.fd === null) {
          segment.fd = fs.openSync(this.segmentPath(segment), 'a');
          created ||= !segment.onDisk;
        }
        writeAll(segment.fd, Buffer.from(segment.pending.join('')));
        fs.fdatasyncSync(segment.fd);
        segment.pending = [];
        segment.onDisk = true;
      }
      if (segment !== tail && segment.fd !== null) {
        fs.closeSync(segment.fd);
        segment.fd = null;
      }
    }
    if (created) syncDirectory(this.serverDir);
    this.durable =
      this.run !== null && this.seq > 0
        ? { run: this.run, seq: this.seq }
        : null;
    this.options.onFlushed?.();
    for (const listener of [...this.flushListeners]) listener();
  }

  /** Calls `listener` after every flush; returns a function that removes it. */
  onFlushed(listener: () => void): () => void {
    this.flushListeners.add(listener);
    return () => {
      this.flushListeners.delete(listener);
    };
  }

  /**
   * Persists `resume.json` through a temporary file, `fsync`, `rename` and a
   * directory `fsync`. Buffered events are flushed first so the file never
   * points past what the journal holds.
   */
  writeResume(state: ResumeState): void {
    if (this.segments.some((segment) => segment.pending.length > 0)) {
      this.flush();
    }
    this.writeAtomic(RESUME_FILE, JSON.stringify(state));
  }

  /**
   * Records the panel's acknowledgement and deletes the segments it fully
   * covers, except the newest one, which still receives appends. Cursors
   * older than the current one are ignored.
   */
  ack(cursor: Cursor): void {
    if (this.ackedCursor && compareCursor(cursor, this.ackedCursor) <= 0) {
      return;
    }
    this.writeAtomic(ACKED_FILE, JSON.stringify(cursor));
    this.ackedCursor = cursor;
    for (const segment of this.segments.slice(0, -1)) {
      if (this.isAcked(segment)) this.removeSegment(segment);
    }
  }

  /**
   * Yields durable events after `after`, in order, in chunks of at most
   * `chunkBytes` serialized bytes (a single larger event forms its own chunk).
   */
  async *unsent(
    after: Cursor | null,
    chunkBytes: number,
  ): AsyncGenerator<BridgeEvent[]> {
    const limit = this.durable;
    if (!limit) return;
    const candidates = this.segments.filter(
      (segment) =>
        !after ||
        segment.run > after.run ||
        (segment.run === after.run && segment.lastSeq > after.seq),
    );
    let chunk: BridgeEvent[] = [];
    let size = 0;
    for (const segment of candidates) {
      let text: string;
      try {
        text = await fs.promises.readFile(this.segmentPath(segment), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      for (const { event } of parseSegment(text).records) {
        const cursor = { run: event.run, seq: event.seq };
        if (after && compareCursor(cursor, after) <= 0) continue;
        if (compareCursor(cursor, limit) > 0) break;
        const bytes = Buffer.byteLength(JSON.stringify(event));
        if (chunk.length > 0 && size + bytes > chunkBytes) {
          yield chunk;
          chunk = [];
          size = 0;
        }
        chunk.push(event);
        size += bytes;
      }
    }
    if (chunk.length > 0) yield chunk;
  }

  /** Stops the periodic flush, flushes the rest and closes the files. */
  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.flush();
    for (const segment of this.segments) {
      if (segment.fd !== null) fs.closeSync(segment.fd);
      segment.fd = null;
    }
  }

  private segmentPath(segment: Segment): string {
    return path.join(this.serverDir, segment.name);
  }

  private load(): void {
    fs.mkdirSync(this.trashDir, { recursive: true });
    for (const name of [ACKED_FILE, RESUME_FILE]) {
      fs.rmSync(path.join(this.serverDir, `${name}.tmp`), { force: true });
    }
    this.loadTrash();
    this.loadAcked();

    const names = fs
      .readdirSync(this.serverDir)
      .flatMap((name) => {
        const match = SEGMENT_NAME.exec(name);
        return match
          ? [{ name, run: Number(match[1]), firstSeq: Number(match[2]) }]
          : [];
      })
      .sort((a, b) => a.run - b.run || a.firstSeq - b.firstSeq);

    for (const { name, run, firstSeq } of names) {
      const file = path.join(this.serverDir, name);
      const header = readHeader(file);
      const segment: Segment = {
        name,
        run,
        firstSeq,
        lastSeq: firstSeq - 1,
        bytes: fs.statSync(file).size,
        pending: [],
        fd: null,
        onDisk: true,
      };
      if (
        !header ||
        header.server_id !== this.options.serverId ||
        header.run !== run
      ) {
        this.moveToTrash(segment);
        continue;
      }
      this.segments.push(segment);
    }

    this.segments.forEach((segment, index) => {
      const next = this.segments[index + 1];
      if (next && next.run === segment.run) {
        segment.lastSeq = next.firstSeq - 1;
      } else {
        this.scanSegment(segment);
      }
    });

    const tail = this.segments[this.segments.length - 1];
    if (tail) {
      this.run = tail.run;
      this.seq = tail.lastSeq;
      this.durable =
        tail.lastSeq > 0 ? { run: tail.run, seq: tail.lastSeq } : null;
    }
    this.logPos = this.findLastLogPos();
  }

  private loadTrash(): void {
    const entries = fs
      .readdirSync(this.trashDir)
      .map((name) => {
        const stat = fs.statSync(path.join(this.trashDir, name));
        return { name, bytes: stat.size, mtime: stat.mtimeMs };
      })
      .sort((a, b) => a.mtime - b.mtime);
    for (const { name, bytes } of entries) this.trash.push({ name, bytes });
  }

  private loadAcked(): void {
    try {
      const parsed = cursorSchema.safeParse(
        parseJson(
          fs.readFileSync(path.join(this.serverDir, ACKED_FILE), 'utf8'),
        ),
      );
      this.ackedCursor = parsed.success ? parsed.data : null;
    } catch {
      this.ackedCursor = null;
    }
  }

  /** Reads the whole segment to find its last `seq` and cut a torn tail. */
  private scanSegment(segment: Segment): void {
    const file = this.segmentPath(segment);
    const { records, validBytes } = parseSegment(fs.readFileSync(file, 'utf8'));
    if (validBytes < segment.bytes) {
      fs.truncateSync(file, validBytes);
      segment.bytes = validBytes;
    }
    const last = records[records.length - 1];
    if (last) segment.lastSeq = last.event.seq;
  }

  private findLastLogPos(): LogPos | null {
    for (const segment of [...this.segments].reverse()) {
      const { records } = parseSegment(
        fs.readFileSync(this.segmentPath(segment), 'utf8'),
      );
      for (const record of records.reverse()) {
        if (record.log_pos) return record.log_pos;
      }
    }
    return null;
  }

  /** Appends a record to the tail segment, rolling to a new one if full. */
  private write(event: PendingEvent, logPos: LogPos | null): BridgeEvent {
    const run = this.run as number;
    const seq = this.seq + 1;
    const stored = { ...event, run, seq } as BridgeEvent;
    const line = `${JSON.stringify({ event: stored, log_pos: logPos })}\n`;
    const size = Buffer.byteLength(line);

    let tail = this.segments[this.segments.length - 1];
    if (
      !tail ||
      tail.run !== run ||
      (tail.lastSeq >= tail.firstSeq &&
        tail.bytes + size > this.options.segmentBytes)
    ) {
      tail = {
        name: segmentName(run, seq),
        run,
        firstSeq: seq,
        lastSeq: seq - 1,
        bytes: 0,
        pending: [],
        fd: null,
        onDisk: false,
      };
      const header = `${JSON.stringify({ server_id: this.options.serverId, run })}\n`;
      tail.pending.push(header);
      tail.bytes = Buffer.byteLength(header);
      this.segments.push(tail);
    }
    tail.pending.push(line);
    tail.bytes += size;
    tail.lastSeq = seq;
    this.seq = seq;
    if (logPos) this.logPos = logPos;
    return stored;
  }

  /**
   * Frees space for `needed` more bytes: trash goes first, oldest first, then
   * live segments, even if unacknowledged. Returns the time span of the lost
   * unacknowledged events.
   */
  private makeRoom(needed: number): GapSpan | null {
    let lost: GapSpan | null = null;
    while (this.totalBytes() + needed > this.options.maxBytes) {
      const oldestTrash = this.trash.shift();
      if (oldestTrash) {
        fs.rmSync(path.join(this.trashDir, oldestTrash.name), { force: true });
        continue;
      }
      const oldest = this.segments[0];
      if (!oldest) break;
      const span = this.unackedSpan([oldest]);
      if (span) lost = lost ? mergeSpans(lost, span) : span;
      this.removeSegment(oldest);
    }
    return lost;
  }

  private totalBytes(): number {
    return (
      this.segments.reduce((sum, segment) => sum + segment.bytes, 0) +
      this.trash.reduce((sum, entry) => sum + entry.bytes, 0)
    );
  }

  private isAcked(segment: Segment): boolean {
    const acked = this.ackedCursor;
    return (
      acked !== null &&
      compareCursor({ run: segment.run, seq: segment.lastSeq }, acked) <= 0
    );
  }

  /** `event_at` span of the events in `segments` that are not acknowledged. */
  private unackedSpan(segments: readonly Segment[]): GapSpan | null {
    let span: GapSpan | null = null;
    for (const segment of segments) {
      if (this.isAcked(segment)) continue;
      for (const { event } of parseSegment(this.segmentText(segment)).records) {
        if (
          this.ackedCursor &&
          compareCursor({ run: event.run, seq: event.seq }, this.ackedCursor) <=
            0
        ) {
          continue;
        }
        // A gap that is itself lost keeps the interval it already stood for.
        const eventSpan: GapSpan =
          event.event_type === 'BRIDGE_GAP'
            ? { from: event.data.from, to: event.data.to }
            : { from: event.event_at, to: event.event_at };
        span = span ? mergeSpans(span, eventSpan) : eventSpan;
      }
    }
    return span;
  }

  private segmentText(segment: Segment): string {
    const onDisk = segment.onDisk
      ? fs.readFileSync(this.segmentPath(segment), 'utf8')
      : '';
    return onDisk + segment.pending.join('');
  }

  private removeSegment(segment: Segment): void {
    const index = this.segments.indexOf(segment);
    if (index >= 0) this.segments.splice(index, 1);
    if (segment.fd !== null) fs.closeSync(segment.fd);
    segment.fd = null;
    fs.rmSync(this.segmentPath(segment), { force: true });
  }

  private moveToTrash(segment: Segment): void {
    if (segment.fd !== null) fs.closeSync(segment.fd);
    segment.fd = null;
    const name = `${this.options.now().getTime()}-${segment.name}`;
    fs.renameSync(this.segmentPath(segment), path.join(this.trashDir, name));
    this.trash.push({ name, bytes: segment.bytes });
  }

  private writeAtomic(name: string, content: string): void {
    const target = path.join(this.serverDir, name);
    const tmp = `${target}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    try {
      writeAll(fd, Buffer.from(content));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
    syncDirectory(this.serverDir);
  }
}
