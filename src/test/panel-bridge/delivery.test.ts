import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../../logger';
import { BridgeClient } from '../../plugins/panel-bridge/client';
import { channelEvent, Journal } from '../../plugins/panel-bridge/journal';
import {
  MAX_BATCH_EVENTS,
  MAX_FRAME_BYTES,
  MAX_UNACKED_BATCHES,
} from '../../plugins/panel-bridge/protocol';
import { MockPanel } from './mock-panel';

const SERVER_ID = '8f0d4c2e-1b7a-4c9e-a3d5-6e2f0b9c1a47';
const TOKEN = 'bridge-token';

let root: string;
let panel: MockPanel;
let journal: Journal;
let clients: BridgeClient[];

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rnsq-'));
  clients = [];
  panel = await MockPanel.start({
    socketPath: path.join(root, 'bridge.sock'),
    servers: { [SERVER_ID]: { token: TOKEN } },
  });
  journal = Journal.open({
    dir: path.join(root, 'journal'),
    serverId: SERVER_ID,
    segmentBytes: 64 * 1024,
    flushIntervalMs: 3_600_000,
  });
});

afterEach(async () => {
  for (const client of clients) client.stop();
  journal.close();
  await panel.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function append(message?: string) {
  return journal.append(
    message === undefined
      ? channelEvent(
          'BRIDGE_STARTED',
          { resumed: false, resume_from: null },
          new Date(),
        )
      : channelEvent('ADMIN_BROADCAST', { message }, new Date()),
    null,
  );
}

/** Starts `run` with `count` durable events. */
function fill(run: number, count: number, message?: string): void {
  journal.startRun(run);
  for (let i = 0; i < count; i += 1) append(message);
  journal.flush();
}

function connect(logCatchUpDone = false): BridgeClient {
  const client = new BridgeClient({
    socketPath: path.join(root, 'bridge.sock'),
    serverId: SERVER_ID,
    token: TOKEN,
    journal,
    logger: createLogger('test', false),
    backoff: { initialMs: 5, maxMs: 20 },
  });
  client.setLogCatchUpDone(logCatchUpDone);
  clients.push(client);
  client.start();
  return client;
}

const batches = () => panel.framesOf(SERVER_ID, 'batch');
const stored = () => panel.events(SERVER_ID);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function segmentFiles(): string[] {
  return fs
    .readdirSync(path.join(root, 'journal', SERVER_ID))
    .filter((name) => name.endsWith('.ndjson'));
}

describe('batch delivery', () => {
  it('sends 2500 events in batches of at most 1000 and deletes acked segments', async () => {
    fill(1, 2500);
    expect(segmentFiles().length).toBeGreaterThan(1);
    connect();

    await panel.waitFor(() => journal.acked?.seq === 2500, 5000);

    expect(batches().map((batch) => batch.events.length)).toEqual([
      MAX_BATCH_EVENTS,
      MAX_BATCH_EVENTS,
      500,
    ]);
    expect(stored().map((event) => event.seq)).toEqual(
      Array.from({ length: 2500 }, (_, i) => i + 1),
    );
    expect(segmentFiles()).toHaveLength(1);
  });

  it('keeps at most 8 batches in flight until acks arrive', async () => {
    fill(1, MAX_BATCH_EVENTS * (MAX_UNACKED_BATCHES + 2));
    panel.holdAcks();
    connect();

    await panel.waitFor(() => batches().length === MAX_UNACKED_BATCHES);
    await sleep(100);
    expect(batches()).toHaveLength(MAX_UNACKED_BATCHES);

    panel.releaseAcks(1);
    await panel.waitFor(() => batches().length === MAX_UNACKED_BATCHES + 1);
    await sleep(100);
    expect(batches()).toHaveLength(MAX_UNACKED_BATCHES + 1);

    panel.releaseAcks();
    await panel.waitFor(() => stored().length === MAX_BATCH_EVENTS * 10, 5000);
    expect(batches()).toHaveLength(10);
  });

  it('keeps every frame within the frame limit', async () => {
    fill(1, 7, 'x'.repeat(1_500_000));
    connect();

    await panel.waitFor(() => stored().length === 7, 5000);

    const sizes = batches().map((batch) => batch.events.length);
    expect(sizes).toEqual([2, 2, 2, 1]);
    for (const batch of batches()) {
      expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(
        MAX_FRAME_BYTES,
      );
    }
  });

  it('does not send events that are not durable yet', async () => {
    fill(1, 3);
    append();
    append();
    const client = connect();

    await panel.waitFor(() => stored().length === 3);
    await sleep(100);
    expect(stored()).toHaveLength(3);

    journal.flush();
    client.notifyFlushed();
    await panel.waitFor(() => stored().length === 5);
    expect(stored().map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it('sends events flushed while connected', async () => {
    fill(1, 2);
    const client = connect();
    await panel.waitFor(() => journal.acked?.seq === 2);

    append();
    journal.flush();
    client.notifyFlushed();

    await panel.waitFor(() => journal.acked?.seq === 3);
    expect(stored()).toHaveLength(3);
  });
});

describe('caught_up', () => {
  it('is set only on the last batch once the log catch-up is done', async () => {
    fill(1, 2500);
    connect(true);

    await panel.waitFor(() => journal.acked?.seq === 2500, 5000);

    expect(batches().map((batch) => batch.caught_up)).toEqual([
      false,
      false,
      true,
    ]);
  });

  it('stays false until the log catch-up is done, then an empty batch reports it', async () => {
    fill(1, 5);
    const client = connect();
    await panel.waitFor(() => journal.acked?.seq === 5);

    expect(panel.caughtUp(SERVER_ID)).toBe(false);
    expect(batches().every((batch) => !batch.caught_up)).toBe(true);

    client.setLogCatchUpDone(true);
    await panel.waitFor(() => panel.caughtUp(SERVER_ID));
    expect(batches().at(-1)).toMatchObject({ events: [], caught_up: true });
  });

  it('is reported once per connection when nothing is left to send', async () => {
    fill(1, 2);
    const client = connect(true);
    await panel.waitFor(() => panel.caughtUp(SERVER_ID));

    client.notifyFlushed();
    client.setLogCatchUpDone(true);
    await sleep(100);

    expect(batches()).toHaveLength(1);
  });
});

describe('resending', () => {
  it('resends after a failed batch without storing duplicates', async () => {
    fill(1, 2500);
    panel.failNextBatch();
    connect();

    await panel.waitFor(() => journal.acked?.seq === 2500, 5000);

    expect(stored().map((event) => event.seq)).toEqual(
      Array.from({ length: 2500 }, (_, i) => i + 1),
    );
    expect(panel.framesOf(SERVER_ID, 'hello').length).toBeGreaterThan(1);
  });

  it('resends from the acknowledged cursor after a lost ack', async () => {
    fill(1, 5);
    panel.loseNextAck();
    connect();
    await panel.waitFor(() => stored().length === 5);
    await sleep(50);
    expect(journal.acked).toBeNull();

    panel.disconnect(SERVER_ID);
    await panel.waitFor(() => journal.acked?.seq === 5);

    expect(batches()).toHaveLength(2);
    expect(stored().map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it('starts a new run after stale_run and sends it', async () => {
    fill(1, 3);
    const client = connect();
    let moved = false;
    client.on('ready', () => {
      if (moved) return;
      moved = true;
      panel.setCursor(SERVER_ID, { run: 2, seq: 5 });
    });

    await panel.waitFor(() => journal.localRun === 3, 5000);
    journal.flush();
    client.notifyFlushed();

    await panel.waitFor(() => stored().length > 0, 5000);
    expect(stored()).toHaveLength(1);
    expect(stored()[0]).toMatchObject({
      run: 3,
      seq: 1,
      event_type: 'BRIDGE_GAP',
      data: { reason: 'journal_lost' },
    });
    expect(journal.acked).toEqual({ run: 3, seq: 1 });
  });
});
