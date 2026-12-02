import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../../logger';
import {
  createBridgeApi,
  type BridgeApi,
} from '../../plugins/panel-bridge/api';
import { BridgeClient } from '../../plugins/panel-bridge/client';
import { Journal } from '../../plugins/panel-bridge/journal';
import { MatchTracker } from '../../plugins/panel-bridge/match-tracker';
import { StateSyncQueue } from '../../plugins/panel-bridge/state-sync';
import { MockPanel } from './mock-panel';

const SERVER_ID = '8f0d4c2e-1b7a-4c9e-a3d5-6e2f0b9c1a47';
const TOKEN = 'bridge-token';

let root: string;
let panel: MockPanel;
let journal: Journal;
let client: BridgeClient;
let queue: StateSyncQueue;
let api: BridgeApi;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rnsq-'));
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
  const logger = createLogger('test', false);
  client = new BridgeClient({
    socketPath: path.join(root, 'bridge.sock'),
    serverId: SERVER_ID,
    token: TOKEN,
    journal,
    logger,
    backoff: { initialMs: 5, maxMs: 20 },
  });
  queue = new StateSyncQueue({ send: (frame) => client.send(frame), logger });
  api = createBridgeApi({ client, queue, matches: new MatchTracker() });
});

afterEach(async () => {
  client.stop();
  journal.close();
  await panel.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const week = {
  week_id: '2026-03-02',
  reset_at: '2026-03-02T03:00:00.000Z',
};

describe('state sync over the bridge', () => {
  it('delivers a frame queued before the connection and removes it on ack', async () => {
    api.stateSync('week_reset', week.week_id, week);
    expect(queue.size).toBe(1);

    client.start();
    await panel.waitFor(() => queue.size === 0);

    expect(panel.stateSyncs(SERVER_ID)).toHaveLength(1);
    expect(panel.stateSyncs(SERVER_ID)[0]).toMatchObject({
      kind: 'week_reset',
      data: week,
    });
  });

  it('sends an unacknowledged frame again after a reconnect and the panel keeps one receipt', async () => {
    client.start();
    await panel.waitFor(() => api.isConnected());
    panel.holdAcks();
    api.stateSync('week_reset', week.week_id, week);
    await panel.waitFor(
      () => panel.framesOf(SERVER_ID, 'state_sync').length === 1,
    );

    panel.disconnect(SERVER_ID);
    await panel.waitFor(
      () => panel.framesOf(SERVER_ID, 'state_sync').length === 2,
    );
    panel.releaseAcks();
    await panel.waitFor(() => queue.size === 0);

    const frames = panel.framesOf(SERVER_ID, 'state_sync');
    expect(frames[0].idempotency_key).toBe(frames[1].idempotency_key);
    expect(panel.stateSyncs(SERVER_ID)).toHaveLength(1);
  });
});
