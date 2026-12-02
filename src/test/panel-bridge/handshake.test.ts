import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createLogger } from '../../logger';
import {
  BridgeClient,
  type BridgeClientOptions,
  type RunChoice,
} from '../../plugins/panel-bridge/client';
import { channelEvent, Journal } from '../../plugins/panel-bridge/journal';
import {
  PROTOCOL_VERSION,
  type BridgeEvent,
  type Cursor,
  type HelloOk,
  type OutboundFrame,
} from '../../plugins/panel-bridge/protocol';
import { CLOSE_BY_PANEL, MockPanel, type MockServer } from './mock-panel';

const SERVER_ID = '8f0d4c2e-1b7a-4c9e-a3d5-6e2f0b9c1a47';
const TOKEN = 'bridge-token';

let root: string;
let socketPath: string;
let panel: MockPanel | null;
let journal: Journal | null;
let clients: BridgeClient[];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rnsq-'));
  socketPath = path.join(root, 'bridge.sock');
  panel = null;
  journal = null;
  clients = [];
});

afterEach(async () => {
  for (const client of clients) client.stop();
  journal?.close();
  await panel?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

async function startPanel(
  server: Partial<MockServer> = {},
  options: { pingIntervalMs?: number } = {},
): Promise<MockPanel> {
  panel = await MockPanel.start({
    socketPath,
    servers: { [SERVER_ID]: { token: TOKEN, ...server } },
    ...options,
  });
  return panel;
}

function openJournal(): Journal {
  journal = Journal.open({
    dir: path.join(root, 'journal'),
    serverId: SERVER_ID,
    flushIntervalMs: 3_600_000,
  });
  return journal;
}

/** Writes `count` events into `run` and makes them durable. */
function fillRun(target: Journal, run: number, count: number): void {
  target.startRun(run);
  for (let i = 0; i < count; i += 1) {
    target.append(
      channelEvent(
        'BRIDGE_STARTED',
        { resumed: false, resume_from: null },
        new Date(),
      ),
      null,
    );
  }
  target.flush();
}

function connect(options: Partial<BridgeClientOptions> = {}) {
  const readies: { ok: HelloOk; choice: RunChoice }[] = [];
  const closes: number[] = [];
  const removed: string[] = [];
  const client = new BridgeClient({
    socketPath,
    serverId: SERVER_ID,
    token: TOKEN,
    journal: journal ?? openJournal(),
    logger: createLogger('test', false),
    backoff: { initialMs: 5, maxMs: 20 },
    ...options,
  });
  client.on('ready', (ok, choice) => readies.push({ ok, choice }));
  client.on('disconnected', (code) => closes.push(code));
  client.on('removed', (message) => removed.push(message));
  clients.push(client);
  client.start();
  return { client, readies, closes, removed };
}

async function journalEvents(target: Journal): Promise<BridgeEvent[]> {
  target.flush();
  const events: BridgeEvent[] = [];
  for await (const chunk of target.unsent(null, 1 << 20)) events.push(...chunk);
  return events;
}

const hellos = (mock: MockPanel) => mock.framesOf(SERVER_ID, 'hello').length;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('bridge handshake', () => {
  it('starts run 1 when there is no journal and no cursor', async () => {
    const mock = await startPanel();
    const { readies } = connect();

    await mock.waitFor(() => readies.length === 1);
    expect(readies[0].ok.next_run).toBe(1);
    expect(readies[0].choice).toEqual({
      run: 1,
      continueLocal: false,
      lostUnacked: false,
    });
    expect(journal?.localRun).toBe(1);
    expect(mock.isConnected(SERVER_ID)).toBe(true);
  });

  it('starts next_run when the panel has a cursor but the journal is empty', async () => {
    const activeMatch = {
      id: '5e7c1a90-2f3b-4d8e-9a61-0c4b7d2e8f15',
      layer: 'Narva_RAAS_v1',
      started_at: '2026-12-01T10:00:00Z',
    };
    const mock = await startPanel({ cursor: { run: 4, seq: 7 }, activeMatch });
    const { readies } = connect();

    await mock.waitFor(() => readies.length === 1);
    expect(readies[0].ok).toEqual({
      cursor: { run: 4, seq: 7 },
      next_run: 5,
      active_match_id: activeMatch.id,
      active_match_layer: activeMatch.layer,
      active_match_started_at: activeMatch.started_at,
    });
    expect(journal?.localRun).toBe(5);
  });

  it('continues the local run when the journal reaches the cursor', async () => {
    const local = openJournal();
    fillRun(local, 3, 10);
    const mock = await startPanel({ cursor: { run: 3, seq: 8 } });
    const { readies } = connect();

    await mock.waitFor(() => readies.length === 1);
    expect(readies[0].choice).toEqual({
      run: 3,
      continueLocal: true,
      lostUnacked: false,
    });
    expect(local.localRun).toBe(3);
    expect(local.lastSeq).toBe(10);
  });

  it('starts a new run with a journal_lost gap when the journal is behind the cursor', async () => {
    const local = openJournal();
    fillRun(local, 3, 5);
    const mock = await startPanel({ cursor: { run: 3, seq: 8 } });
    const { readies } = connect();

    await mock.waitFor(() => readies.length === 1);
    expect(readies[0].choice).toEqual({
      run: 4,
      continueLocal: false,
      lostUnacked: true,
    });
    const events = await journalEvents(local);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      run: 4,
      seq: 1,
      event_type: 'BRIDGE_GAP',
      data: { reason: 'journal_lost' },
    });
  });

  it('retries with backoff after a token error and never becomes ready', async () => {
    const mock = await startPanel();
    const { client, readies } = connect({ token: 'wrong' });

    await mock.waitFor(() => hellos(mock) >= 3);
    expect(readies).toHaveLength(0);
    expect(mock.isConnected(SERVER_ID)).toBe(false);
    expect(client.state).not.toBe('ready');
  });

  it('stays down after server_removed', async () => {
    const mock = await startPanel({ removed: true });
    const { client, removed } = connect();

    await mock.waitFor(() => client.state === 'removed');
    await sleep(100);
    expect(hellos(mock)).toBe(1);
    expect(removed).toEqual(['the server was removed']);
  });

  it('closes the older connection with 4000 when a newer one authenticates', async () => {
    const mock = await startPanel();
    const { readies, closes } = connect({
      backoff: { initialMs: 200, maxMs: 200 },
    });
    await mock.waitFor(() => readies.length === 1);

    const newer = new WebSocket(`ws+unix://${socketPath}:/bridge`);
    const newerFrames: OutboundFrame[] = [];
    let newerClose: number | null = null;
    newer.on('message', (data) => {
      newerFrames.push(JSON.parse(data.toString()) as OutboundFrame);
    });
    newer.on('close', (code) => {
      newerClose = code;
    });
    newer.on('open', () => {
      newer.send(
        JSON.stringify({
          type: 'hello',
          protocol: PROTOCOL_VERSION,
          server_id: SERVER_ID,
          token: TOKEN,
          acked: null,
          rnsquadjs_version: 'test',
        }),
      );
    });

    await mock.waitFor(() => closes.length === 1);
    expect(closes[0]).toBe(CLOSE_BY_PANEL);
    expect(newerFrames.map((frame) => frame.type)).toEqual(['hello_ok']);

    await mock.waitFor(() => readies.length === 2);
    await mock.waitFor(() => newerClose !== null);
    expect(newerClose).toBe(CLOSE_BY_PANEL);
  });

  it('rejects a protocol mismatch with hello_error protocol', async () => {
    const mock = await startPanel();
    const raw = new WebSocket(`ws+unix://${socketPath}:/bridge`);
    const frames: OutboundFrame[] = [];
    let closed = false;
    raw.on('message', (data) => {
      frames.push(JSON.parse(data.toString()) as OutboundFrame);
    });
    raw.on('close', () => {
      closed = true;
    });
    raw.on('open', () => {
      raw.send(
        JSON.stringify({
          type: 'hello',
          protocol: PROTOCOL_VERSION + 1,
          server_id: SERVER_ID,
          token: TOKEN,
          acked: null,
          rnsquadjs_version: 'test',
        }),
      );
    });

    await mock.waitFor(() => closed);
    expect(frames).toEqual([
      expect.objectContaining({ type: 'hello_error', code: 'protocol' }),
    ]);
    expect(mock.isConnected(SERVER_ID)).toBe(false);
  });

  it('reconnects when the panel stays silent past the liveness timeout', async () => {
    const mock = await startPanel({}, { pingIntervalMs: 60_000 });
    const { readies, closes } = connect({ livenessMs: 100 });

    await mock.waitFor(() => readies.length >= 2);
    expect(closes.length).toBeGreaterThanOrEqual(1);
    expect(hellos(mock)).toBeGreaterThanOrEqual(2);
  });

  it('keeps the connection while the panel pings', async () => {
    const mock = await startPanel({}, { pingIntervalMs: 20 });
    const { readies, closes } = connect({ livenessMs: 100 });

    await mock.waitFor(() => readies.length === 1);
    await sleep(300);
    expect(closes).toHaveLength(0);
    expect(readies).toHaveLength(1);
  });

  it('acks the last event of a batch and drops events the cursor covers', async () => {
    const mock = await startPanel({ cursor: { run: 2, seq: 3 } });
    const local = openJournal();
    fillRun(local, 2, 5);
    const acks: Cursor[] = [];
    const { client, readies } = connect();
    client.on('ack', ({ run, seq }) => acks.push({ run, seq }));
    await mock.waitFor(() => readies.length === 1);

    const events = await journalEvents(local);
    expect(client.send({ type: 'batch', events, caught_up: true })).toBe(true);

    await mock.waitFor(() => acks.length === 1);
    expect(acks[0]).toEqual({ run: 2, seq: 5 });
    expect(mock.events(SERVER_ID).map((event) => event.seq)).toEqual([4, 5]);
    expect(mock.cursor(SERVER_ID)).toEqual({ run: 2, seq: 5 });
    expect(mock.caughtUp(SERVER_ID)).toBe(true);
  });
});
