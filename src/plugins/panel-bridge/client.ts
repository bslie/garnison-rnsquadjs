import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket, { type RawData } from 'ws';
import type { Logger } from '../../logger';
import type { Journal } from './journal';
import {
  MAX_FRAME_BYTES,
  PONG_TIMEOUT_SECS,
  PROTOCOL_VERSION,
  type HelloError,
  type HelloOk,
  type InboundFrame,
  type OutboundFrame,
} from './protocol';

const BRIDGE_PATH = '/bridge';
const DEFAULT_BACKOFF_INITIAL_MS = 1000;
const DEFAULT_BACKOFF_MAX_MS = 30_000;
const CLOSE_NORMAL = 1000;

/** What the journal holds when the panel answers `hello`. */
export type LocalRun = {
  /** `run` of the newest segment, `null` without a journal. */
  run: number | null;
  /** Last `seq` written in `run`. */
  lastSeq: number;
  /** Whether the journal holds events the panel has not acknowledged. */
  hasUnacked: boolean;
};

/** The run to write after `hello_ok`. */
export type RunChoice = {
  run: number;
  /** `true`: keep appending to the local run and resend its unsent tail. */
  continueLocal: boolean;
  /** A new run discards unacknowledged events (`BRIDGE_GAP` `journal_lost`). */
  lostUnacked: boolean;
};

/**
 * Picks the run after `hello_ok`. The local run continues when it reaches
 * at least as far as the panel's cursor; otherwise (no journal, an older run,
 * or a journal shorter than the cursor) a new run `next_run` starts.
 */
export function selectRun(local: LocalRun, ok: HelloOk): RunChoice {
  const cursor = ok.cursor;
  if (
    local.run !== null &&
    (cursor === null ||
      local.run > cursor.run ||
      (local.run === cursor.run && local.lastSeq >= cursor.seq))
  ) {
    return { run: local.run, continueLocal: true, lostUnacked: false };
  }
  return {
    run: ok.next_run,
    continueLocal: false,
    lostUnacked: local.run !== null && local.hasUnacked,
  };
}

/** Version of the nearest `package.json` above `dir`. */
export function packageVersion(
  dir = path.dirname(fileURLToPath(import.meta.url)),
): string {
  for (let current = dir; ; current = path.dirname(current)) {
    const file = path.join(current, 'package.json');
    if (fs.existsSync(file)) {
      const { version } = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        version?: unknown;
      };
      return typeof version === 'string' ? version : 'unknown';
    }
    if (path.dirname(current) === current) return 'unknown';
  }
}

type FrameOf<T extends OutboundFrame['type']> = Extract<
  OutboundFrame,
  { type: T }
>;

/** Panel frames delivered to handlers once the connection is ready. */
export type DispatchedType = Exclude<
  OutboundFrame['type'],
  'hello_ok' | 'hello_error'
>;

const DISPATCHED: ReadonlySet<string> = new Set<DispatchedType>([
  'error',
  'ack',
  'state_sync_ack',
  'command',
  'ban_list',
  'ban_change',
  'maintenance_plan',
  'maintenance_cancel',
]);

function isDispatched(frame: OutboundFrame): frame is FrameOf<DispatchedType> {
  return DISPATCHED.has(frame.type);
}

/** Events of {@link BridgeClient.on}. */
export type BridgeClientEvents = {
  [T in DispatchedType]: (frame: FrameOf<T>) => void;
} & {
  /** `hello_ok` arrived and the journal is on the chosen run. */
  ready: (ok: HelloOk, choice: RunChoice) => void;
  /** A ready connection closed; a reconnect follows unless stopped. */
  disconnected: (code: number, reason: string) => void;
  /** The panel removed the server; the client stays down until restart. */
  removed: (message: string) => void;
};

/** Frames the client may send; `hello` is sent by the client itself. */
export type OutgoingFrame = Exclude<InboundFrame, { type: 'hello' }>;

/** `waiting`: between a close and the next connect attempt. */
export type BridgeClientState =
  | 'idle'
  | 'connecting'
  | 'ready'
  | 'waiting'
  | 'removed'
  | 'stopped';

/** Options of {@link BridgeClient}. */
export type BridgeClientOptions = {
  /** Path of the panel's `bridge.sock`. */
  socketPath: string;
  serverId: string;
  token: string;
  journal: Journal;
  logger: Logger;
  /** Reported as `rnsquadjs_version`; defaults to the package version. */
  version?: string;
  /** Reconnect delay bounds; each delay is uniform in `[0, bound)`. */
  backoff?: { initialMs?: number; maxMs?: number };
  /** Silence after which the connection is considered dead. */
  livenessMs?: number;
  random?: () => number;
};

/**
 * The bridge connection of one server: `hello`, run selection on `hello_ok`,
 * typed dispatch of panel frames, liveness and reconnects with backoff.
 */
export class BridgeClient {
  private readonly handlers = new Map<
    keyof BridgeClientEvents,
    Set<(...args: never[]) => void>
  >();
  private readonly backoffInitialMs: number;
  private readonly backoffMaxMs: number;
  private readonly livenessMs: number;
  private readonly version: string;
  private socket: WebSocket | null = null;
  private current: BridgeClientState = 'idle';
  private attempt = 0;
  private lastSeen = 0;
  private helloError: HelloError | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private livenessTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: BridgeClientOptions) {
    this.backoffInitialMs =
      options.backoff?.initialMs ?? DEFAULT_BACKOFF_INITIAL_MS;
    this.backoffMaxMs = options.backoff?.maxMs ?? DEFAULT_BACKOFF_MAX_MS;
    this.livenessMs = options.livenessMs ?? PONG_TIMEOUT_SECS * 1000;
    this.version = options.version ?? packageVersion();
  }

  get state(): BridgeClientState {
    return this.current;
  }

  /** Connects; later calls do nothing. */
  start(): void {
    if (this.current === 'idle') this.connect();
  }

  /** Closes the connection for good. */
  stop(): void {
    this.current = 'stopped';
    this.clearTimers();
    this.socket?.close(CLOSE_NORMAL);
  }

  /** Sends a frame on a ready connection; `false` when there is none. */
  send(frame: OutgoingFrame): boolean {
    const socket = this.socket;
    if (
      this.current !== 'ready' ||
      !socket ||
      socket.readyState !== WebSocket.OPEN
    ) {
      return false;
    }
    socket.send(JSON.stringify(frame));
    return true;
  }

  /** Registers a handler; returns a function that removes it. */
  on<K extends keyof BridgeClientEvents>(
    event: K,
    handler: BridgeClientEvents[K],
  ): () => void {
    const handlers = this.handlers.get(event) ?? new Set();
    this.handlers.set(event, handlers);
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
    };
  }

  private emit(event: keyof BridgeClientEvents, ...args: unknown[]): void {
    for (const handler of this.handlers.get(event) ?? []) {
      try {
        (handler as (...params: unknown[]) => void)(...args);
      } catch (error) {
        this.options.logger.error(
          `panel bridge: ${event} handler failed: ${String(error)}`,
        );
      }
    }
  }

  private connect(): void {
    this.current = 'connecting';
    this.helloError = null;
    const socket = new WebSocket(
      `ws+unix://${this.options.socketPath}:${BRIDGE_PATH}`,
      { maxPayload: MAX_FRAME_BYTES, handshakeTimeout: this.livenessMs },
    );
    this.socket = socket;
    socket.on('open', () => {
      this.touch();
      this.armLiveness(socket);
      const hello: InboundFrame = {
        type: 'hello',
        protocol: PROTOCOL_VERSION,
        server_id: this.options.serverId,
        token: this.options.token,
        acked: this.options.journal.acked,
        rnsquadjs_version: this.version,
      };
      socket.send(JSON.stringify(hello));
    });
    socket.on('message', (data, isBinary) => {
      this.touch();
      if (socket === this.socket) this.receive(socket, data, isBinary);
    });
    socket.on('ping', () => this.touch());
    socket.on('pong', () => this.touch());
    socket.on('error', (error) => {
      this.options.logger.warn(`panel bridge: ${error.message}`);
    });
    socket.on('close', (code, reason) => {
      this.closed(socket, code, reason.toString());
    });
  }

  private touch(): void {
    this.lastSeen = Date.now();
  }

  private armLiveness(socket: WebSocket): void {
    const check = () => {
      const silent = Date.now() - this.lastSeen;
      if (silent >= this.livenessMs) {
        this.options.logger.warn(
          `panel bridge: no frame or ping for ${silent} ms, reconnecting`,
        );
        socket.terminate();
      } else {
        this.livenessTimer = setTimeout(check, this.livenessMs - silent);
      }
    };
    this.livenessTimer = setTimeout(check, this.livenessMs);
  }

  private receive(socket: WebSocket, data: RawData, isBinary: boolean): void {
    let frame: OutboundFrame;
    try {
      if (isBinary) throw new Error('binary frame');
      frame = JSON.parse(data.toString()) as OutboundFrame;
    } catch (error) {
      this.options.logger.warn(
        `panel bridge: malformed frame ignored: ${String(error)}`,
      );
      return;
    }

    if (this.current === 'connecting') {
      if (frame.type === 'hello_ok') {
        this.handshake(socket, {
          cursor: frame.cursor,
          next_run: frame.next_run,
          active_match_id: frame.active_match_id,
          active_match_layer: frame.active_match_layer,
          active_match_started_at: frame.active_match_started_at,
        });
      } else if (frame.type === 'hello_error') {
        this.helloError = frame;
        this.options.logger.error(
          `panel bridge: hello rejected (${frame.code}): ${frame.message}`,
        );
      } else {
        this.options.logger.warn(
          `panel bridge: ${String(frame.type)} before hello_ok ignored`,
        );
      }
      return;
    }

    if (!isDispatched(frame)) {
      this.options.logger.warn(
        `panel bridge: unexpected frame ${String(frame.type)} ignored`,
      );
      return;
    }
    if (frame.type === 'error') {
      this.options.logger.error(
        `panel bridge: ${frame.code} error: ${frame.message}`,
      );
    }
    this.emit(frame.type, frame);
  }

  private handshake(socket: WebSocket, ok: HelloOk): void {
    const journal = this.options.journal;
    const choice = selectRun(
      {
        run: journal.localRun,
        lastSeq: journal.lastSeq,
        hasUnacked: journal.hasUnacked(),
      },
      ok,
    );
    try {
      if (!choice.continueLocal) journal.startRun(choice.run);
    } catch (error) {
      this.options.logger.error(
        `panel bridge: cannot start run ${choice.run}: ${String(error)}`,
      );
      socket.terminate();
      return;
    }
    this.attempt = 0;
    this.current = 'ready';
    this.options.logger.log(
      `panel bridge: connected, ${choice.continueLocal ? 'continuing' : 'starting'} run ${choice.run}`,
    );
    this.emit('ready', ok, choice);
  }

  private closed(socket: WebSocket, code: number, reason: string): void {
    if (socket !== this.socket) return;
    this.socket = null;
    if (this.livenessTimer) clearTimeout(this.livenessTimer);
    this.livenessTimer = null;
    const wasReady = this.current === 'ready';
    if (this.current === 'stopped') return;

    if (this.helloError?.code === 'server_removed') {
      this.current = 'removed';
      this.emit('removed', this.helloError.message);
      return;
    }
    this.current = 'waiting';
    if (wasReady) this.emit('disconnected', code, reason);
    if (this.current !== 'waiting') return;

    const bound = Math.min(
      this.backoffMaxMs,
      this.backoffInitialMs * 2 ** this.attempt,
    );
    if (bound < this.backoffMaxMs) this.attempt += 1;
    const delay = Math.floor((this.options.random ?? Math.random)() * bound);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  private clearTimers(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.livenessTimer) clearTimeout(this.livenessTimer);
    this.retryTimer = null;
    this.livenessTimer = null;
  }
}
