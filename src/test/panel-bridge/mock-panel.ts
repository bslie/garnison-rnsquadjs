import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  COMMAND_TIMEOUT_MS,
  MAX_FRAME_BYTES,
  PING_INTERVAL_SECS,
  PONG_TIMEOUT_SECS,
  PROTOCOL_VERSION,
  type BanChange,
  type BanEntry,
  type BridgeEvent,
  type Command,
  type CommandResult,
  type Cursor,
  type HelloErrorCode,
  type InboundFrame,
  type MaintenancePlan,
  type OutboundFrame,
  type StateSync,
} from '../../plugins/panel-bridge/protocol';

/** Path of the bridge WebSocket on the panel's socket. */
export const BRIDGE_PATH = '/bridge';

/** Close code of connections the panel closes on purpose. */
export const CLOSE_BY_PANEL = 4000;

const HELLO_TIMEOUT_MS = 10_000;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/** The match the panel believes is running. */
export type MockActiveMatch = {
  id: string;
  layer: string;
  started_at: string;
};

/** A server as the panel's database holds it. */
export type MockServer = {
  token: string;
  removed?: boolean;
  cursor?: Cursor | null;
  activeMatch?: MockActiveMatch | null;
};

/** Options of {@link MockPanel.start}. */
export type MockPanelOptions = {
  socketPath: string;
  servers: Record<string, MockServer>;
  pingIntervalMs?: number;
  /** Silence after which the panel drops a connection. */
  livenessMs?: number;
  helloTimeoutMs?: number;
};

type ServerState = {
  token: string;
  removed: boolean;
  cursor: Cursor | null;
  activeMatch: MockActiveMatch | null;
  events: BridgeEvent[];
  frames: InboundFrame[];
  receipts: Map<string, StateSync>;
  caughtUp: boolean;
  session: WebSocket | null;
};

type PendingCommand = {
  resolve: (result: CommandResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

function compareCursor(a: Cursor, b: Cursor): number {
  return a.run !== b.run ? a.run - b.run : a.seq - b.seq;
}

function positionOf(event: BridgeEvent): Cursor {
  return { run: event.run, seq: event.seq };
}

function parseFrame(data: RawData, isBinary: boolean): InboundFrame | null {
  if (isBinary) return null;
  try {
    const frame: unknown = JSON.parse(data.toString());
    return typeof frame === 'object' &&
      frame !== null &&
      typeof (frame as { type?: unknown }).type === 'string'
      ? (frame as InboundFrame)
      : null;
  } catch {
    return null;
  }
}

/**
 * In-process stand-in for the panel's `bridge.sock`, speaking the bridge
 * protocol over a WebSocket on a Unix socket. It keeps the cursor, stored
 * events and received frames per server and exposes hooks to inject failures.
 */
export class MockPanel {
  private readonly servers = new Map<string, ServerState>();
  private readonly sockets = new Set<WebSocket>();
  private readonly pending = new Map<string, PendingCommand>();
  private failBatch = false;
  private loseAck = false;
  private holdingAcks = false;
  private heldAcks: { socket: WebSocket; frame: OutboundFrame }[] = [];

  private constructor(
    private readonly options: Required<Omit<MockPanelOptions, 'servers'>>,
    servers: Record<string, MockServer>,
    private readonly http: http.Server,
    private readonly wss: WebSocketServer,
  ) {
    for (const [id, server] of Object.entries(servers)) {
      this.servers.set(id, {
        token: server.token,
        removed: server.removed ?? false,
        cursor: server.cursor ?? null,
        activeMatch: server.activeMatch ?? null,
        events: [],
        frames: [],
        receipts: new Map(),
        caughtUp: false,
        session: null,
      });
    }
    wss.on('connection', (socket) => this.accept(socket));
  }

  /** Starts listening on `socketPath`, replacing a stale socket file. */
  static async start(options: MockPanelOptions): Promise<MockPanel> {
    fs.rmSync(options.socketPath, { force: true });
    const server = http.createServer((_, response) => {
      response.writeHead(404).end();
    });
    const wss = new WebSocketServer({
      server,
      path: BRIDGE_PATH,
      maxPayload: MAX_FRAME_BYTES,
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    return new MockPanel(
      {
        socketPath: options.socketPath,
        pingIntervalMs: options.pingIntervalMs ?? PING_INTERVAL_SECS * 1000,
        livenessMs: options.livenessMs ?? PONG_TIMEOUT_SECS * 1000,
        helloTimeoutMs: options.helloTimeoutMs ?? HELLO_TIMEOUT_MS,
      },
      options.servers,
      server,
      wss,
    );
  }

  /** Stored cursor of the server. */
  cursor(serverId: string): Cursor | null {
    return this.state(serverId).cursor;
  }

  /** Moves the stored cursor, as if another connection had written. */
  setCursor(serverId: string, cursor: Cursor | null): void {
    this.state(serverId).cursor = cursor;
  }

  /** Events stored for the server, duplicates already dropped. */
  events(serverId: string): BridgeEvent[] {
    return this.state(serverId).events;
  }

  /** Every frame received from the server, `hello` included. */
  frames(serverId: string): InboundFrame[] {
    return this.state(serverId).frames;
  }

  /** Frames of one type received from the server. */
  framesOf<T extends InboundFrame['type']>(
    serverId: string,
    type: T,
  ): Extract<InboundFrame, { type: T }>[] {
    return this.frames(serverId).filter(
      (frame): frame is Extract<InboundFrame, { type: T }> =>
        frame.type === type,
    );
  }

  /** `state_sync` frames by first receipt; repeats of a key are not listed. */
  stateSyncs(serverId: string): StateSync[] {
    return [...this.state(serverId).receipts.values()];
  }

  /** Whether a `batch` with `caught_up = true` arrived. */
  caughtUp(serverId: string): boolean {
    return this.state(serverId).caughtUp;
  }

  /** Whether the server has an authenticated connection. */
  isConnected(serverId: string): boolean {
    return this.state(serverId).session !== null;
  }

  /** Closes the connection on the next `batch` without storing or acking it. */
  failNextBatch(): void {
    this.failBatch = true;
  }

  /** Stores the next `batch` but never sends its `ack`. */
  loseNextAck(): void {
    this.loseAck = true;
  }

  /** Queues the `ack` of every following `batch` and `state_sync` until it is released. */
  holdAcks(): void {
    this.holdingAcks = true;
  }

  /**
   * Sends the oldest `count` queued acks and keeps holding the rest; without
   * `count` it sends all of them and stops holding.
   */
  releaseAcks(count?: number): void {
    if (count === undefined) this.holdingAcks = false;
    for (const { socket, frame } of this.heldAcks.splice(
      0,
      count ?? this.heldAcks.length,
    )) {
      if (socket.readyState === WebSocket.OPEN)
        socket.send(JSON.stringify(frame));
    }
  }

  /** Closes the server's connection as the panel does on removal. */
  disconnect(serverId: string): void {
    this.state(serverId).session?.close(CLOSE_BY_PANEL, 'closed by the panel');
  }

  /** Sends a frame to the server; `false` when it is not connected. */
  send(serverId: string, frame: OutboundFrame): boolean {
    const session = this.state(serverId).session;
    if (!session || session.readyState !== WebSocket.OPEN) return false;
    session.send(JSON.stringify(frame));
    return true;
  }

  /**
   * Sends a `command` and resolves with its `command_result`; rejects when
   * the server is offline or does not answer in time.
   */
  command(
    serverId: string,
    command: DistributiveOmit<Command, 'request_id'>,
    timeoutMs = COMMAND_TIMEOUT_MS,
  ): Promise<CommandResult> {
    const request_id = randomUUID();
    const frame = { type: 'command', request_id, ...command } as OutboundFrame;
    return new Promise((resolve, reject) => {
      if (!this.send(serverId, frame)) {
        reject(new Error(`server ${serverId} is offline`));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(request_id);
        reject(new Error(`command ${request_id} timed out`));
      }, timeoutMs);
      this.pending.set(request_id, { resolve, reject, timer });
    });
  }

  sendBanList(serverId: string, bans: BanEntry[]): boolean {
    return this.send(serverId, { type: 'ban_list', bans });
  }

  sendBanChange(serverId: string, change: BanChange): boolean {
    return this.send(serverId, { type: 'ban_change', ...change });
  }

  sendMaintenancePlan(serverId: string, plan: MaintenancePlan): boolean {
    return this.send(serverId, { type: 'maintenance_plan', ...plan });
  }

  sendMaintenanceCancel(serverId: string, planId: string): boolean {
    return this.send(serverId, {
      type: 'maintenance_cancel',
      plan_id: planId,
    });
  }

  /** Resolves once `predicate` holds; rejects after `timeoutMs`. */
  async waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() >= deadline) {
        throw new Error(`condition not met within ${timeoutMs} ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  /** Drops every connection and stops listening. */
  async close(): Promise<void> {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error('the mock panel closed'));
    }
    this.pending.clear();
    for (const socket of this.sockets) socket.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
    fs.rmSync(this.options.socketPath, { force: true });
  }

  private state(serverId: string): ServerState {
    const state = this.servers.get(serverId);
    if (!state) throw new Error(`unknown server ${serverId}`);
    return state;
  }

  private accept(socket: WebSocket): void {
    this.sockets.add(socket);
    let lastSeen = Date.now();
    let serverId: string | null = null;
    const helloTimer = setTimeout(
      () => socket.terminate(),
      this.options.helloTimeoutMs,
    );
    const pingTimer = setInterval(() => {
      if (Date.now() - lastSeen >= this.options.livenessMs) {
        socket.terminate();
      } else if (socket.readyState === WebSocket.OPEN) {
        socket.ping();
      }
    }, this.options.pingIntervalMs);
    const seen = () => {
      lastSeen = Date.now();
    };
    socket.on('ping', seen);
    socket.on('pong', seen);
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      clearTimeout(helloTimer);
      clearInterval(pingTimer);
      this.sockets.delete(socket);
      const state = serverId === null ? null : this.servers.get(serverId);
      if (state?.session === socket) state.session = null;
    });
    socket.on('message', (data, isBinary) => {
      seen();
      if (socket.readyState !== WebSocket.OPEN) return;
      const frame = parseFrame(data, isBinary);
      if (serverId === null) {
        clearTimeout(helloTimer);
        serverId = this.hello(socket, frame);
        return;
      }
      const state = this.state(serverId);
      if (!frame) {
        this.closeWith(socket, {
          type: 'error',
          code: 'protocol',
          message: 'malformed frame',
        });
        return;
      }
      state.frames.push(frame);
      this.handle(socket, state, frame);
    });
  }

  /** Authenticates `hello`; returns the server id once `hello_ok` is sent. */
  private hello(socket: WebSocket, frame: InboundFrame | null): string | null {
    const reject = (code: HelloErrorCode, message: string) => {
      this.closeWith(socket, { type: 'hello_error', code, message });
      return null;
    };
    if (!frame || frame.type !== 'hello') {
      return reject('protocol', 'the first frame must be hello');
    }
    const state = this.servers.get(frame.server_id);
    state?.frames.push(frame);
    if (frame.protocol !== PROTOCOL_VERSION) {
      return reject(
        'protocol',
        `unsupported protocol ${frame.protocol}, expected ${PROTOCOL_VERSION}`,
      );
    }
    if (!state || state.token !== frame.token) {
      return reject('token', 'invalid server or token');
    }
    if (state.removed)
      return reject('server_removed', 'the server was removed');

    state.session?.close(CLOSE_BY_PANEL, 'replaced by a newer connection');
    state.session = socket;
    state.caughtUp = false;
    const cursor = state.cursor;
    socket.send(
      JSON.stringify({
        type: 'hello_ok',
        cursor,
        next_run: cursor ? cursor.run + 1 : 1,
        active_match_id: state.activeMatch?.id ?? null,
        active_match_layer: state.activeMatch?.layer ?? null,
        active_match_started_at: state.activeMatch?.started_at ?? null,
      } satisfies OutboundFrame),
    );
    return frame.server_id;
  }

  private handle(
    socket: WebSocket,
    state: ServerState,
    frame: InboundFrame,
  ): void {
    switch (frame.type) {
      case 'hello':
        this.closeWith(socket, {
          type: 'error',
          code: 'protocol',
          message: 'hello was already received',
        });
        return;
      case 'batch':
        this.batch(socket, state, frame.events, frame.caught_up);
        return;
      case 'state_sync':
        if (!state.receipts.has(frame.idempotency_key)) {
          state.receipts.set(frame.idempotency_key, frame);
        }
        this.reply(socket, {
          type: 'state_sync_ack',
          idempotency_key: frame.idempotency_key,
        });
        return;
      case 'command_result': {
        const waiter = this.pending.get(frame.request_id);
        if (waiter) {
          clearTimeout(waiter.timer);
          this.pending.delete(frame.request_id);
          waiter.resolve(frame);
        }
        return;
      }
      case 'maintenance_ready':
      case 'restart_request':
        return;
    }
  }

  /** Mirrors the panel's event writer: stale runs, duplicates, cumulative ack. */
  private batch(
    socket: WebSocket,
    state: ServerState,
    events: BridgeEvent[],
    caughtUp: boolean,
  ): void {
    if (this.failBatch) {
      this.failBatch = false;
      socket.terminate();
      return;
    }
    const cursor = state.cursor;
    const stale = events.find((event) => cursor && event.run < cursor.run);
    if (cursor && stale) {
      this.closeWith(socket, {
        type: 'error',
        code: 'stale_run',
        message: `batch run ${stale.run} is older than the stored run ${cursor.run}`,
      });
      return;
    }
    const fresh = events.filter(
      (event) => !cursor || compareCursor(positionOf(event), cursor) > 0,
    );
    state.events.push(...fresh);
    const last = fresh[fresh.length - 1];
    if (last) state.cursor = positionOf(last);
    if (caughtUp) state.caughtUp = true;

    const acked = events[events.length - 1];
    if (!acked) return;
    if (this.loseAck) {
      this.loseAck = false;
      return;
    }
    const ack = { type: 'ack', ...positionOf(acked) } satisfies OutboundFrame;
    this.reply(socket, ack);
  }

  /** Sends an acknowledgement now, or keeps it while acks are held. */
  private reply(socket: WebSocket, frame: OutboundFrame): void {
    if (this.holdingAcks) {
      this.heldAcks.push({ socket, frame });
      return;
    }
    socket.send(JSON.stringify(frame));
  }

  private closeWith(socket: WebSocket, frame: OutboundFrame): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(frame));
    }
    socket.close();
  }
}
