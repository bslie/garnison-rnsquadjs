import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../../logger';
import { MockPanel } from '../../test/panel-bridge/mock-panel';
import {
  BridgeClient,
  packageVersion,
  selectRun,
  type LocalRun,
  type RunChoice,
} from './client';
import { channelEvent, Journal } from './journal';
import { PROTOCOL_VERSION, type Cursor, type HelloOk } from './protocol';

const SERVER_ID = '3c1f2b9a-7d4e-4f6a-8b2c-1e5d9a0f7c33';
const TOKEN = 'bridge-token';

function helloOk(cursor: Cursor | null): HelloOk {
  return {
    cursor,
    next_run: cursor ? cursor.run + 1 : 1,
    active_match_id: null,
    active_match_layer: null,
    active_match_started_at: null,
  };
}

describe('selectRun', () => {
  const none: LocalRun = { run: null, lastSeq: 0, hasUnacked: false };
  const cases: [string, LocalRun, Cursor | null, RunChoice][] = [
    [
      'starts run 1 without a journal or cursor',
      none,
      null,
      { run: 1, continueLocal: false, lostUnacked: false },
    ],
    [
      'starts next_run without a journal',
      none,
      { run: 4, seq: 7 },
      { run: 5, continueLocal: false, lostUnacked: false },
    ],
    [
      'continues the local run when the panel has no cursor',
      { run: 2, lastSeq: 9, hasUnacked: true },
      null,
      { run: 2, continueLocal: true, lostUnacked: false },
    ],
    [
      'continues a local run newer than the cursor',
      { run: 5, lastSeq: 1, hasUnacked: true },
      { run: 4, seq: 900 },
      { run: 5, continueLocal: true, lostUnacked: false },
    ],
    [
      'continues the cursor run when the journal reaches the cursor exactly',
      { run: 4, lastSeq: 7, hasUnacked: false },
      { run: 4, seq: 7 },
      { run: 4, continueLocal: true, lostUnacked: false },
    ],
    [
      'continues the cursor run when the journal is ahead of the cursor',
      { run: 4, lastSeq: 12, hasUnacked: true },
      { run: 4, seq: 7 },
      { run: 4, continueLocal: true, lostUnacked: false },
    ],
    [
      'starts next_run and loses unacked events when the journal is shorter than the cursor',
      { run: 4, lastSeq: 5, hasUnacked: true },
      { run: 4, seq: 7 },
      { run: 5, continueLocal: false, lostUnacked: true },
    ],
    [
      'starts next_run when the local run is older than the cursor',
      { run: 3, lastSeq: 50, hasUnacked: false },
      { run: 4, seq: 7 },
      { run: 5, continueLocal: false, lostUnacked: false },
    ],
    [
      'reports lost events when an older local run had unacked events',
      { run: 3, lastSeq: 50, hasUnacked: true },
      { run: 4, seq: 7 },
      { run: 5, continueLocal: false, lostUnacked: true },
    ],
  ];

  it.each(cases)('%s', (_, local, cursor, expected) => {
    expect(selectRun(local, helloOk(cursor))).toEqual(expected);
  });
});

describe('packageVersion', () => {
  it('reads the version of the nearest package.json', () => {
    const { version } = JSON.parse(
      fs.readFileSync(path.resolve('package.json'), 'utf8'),
    ) as { version: string };
    expect(packageVersion()).toBe(version);
  });
});

describe('BridgeClient hello', () => {
  let root: string;
  let panel: MockPanel;
  let journal: Journal;
  let client: BridgeClient | null;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rnsq-'));
    panel = await MockPanel.start({
      socketPath: path.join(root, 'bridge.sock'),
      servers: { [SERVER_ID]: { token: TOKEN } },
    });
    journal = Journal.open({
      dir: path.join(root, 'journal'),
      serverId: SERVER_ID,
      flushIntervalMs: 3_600_000,
    });
    client = null;
  });

  afterEach(async () => {
    client?.stop();
    journal.close();
    await panel.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function connect(): BridgeClient {
    client = new BridgeClient({
      socketPath: path.join(root, 'bridge.sock'),
      serverId: SERVER_ID,
      token: TOKEN,
      journal,
      logger: createLogger('test', false),
      version: '9.9.9',
    });
    client.start();
    return client;
  }

  it('sends acked as null when nothing was acknowledged', async () => {
    connect();
    await panel.waitFor(() => panel.framesOf(SERVER_ID, 'hello').length > 0);
    expect(panel.framesOf(SERVER_ID, 'hello')[0]).toEqual({
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      server_id: SERVER_ID,
      token: TOKEN,
      acked: null,
      rnsquadjs_version: '9.9.9',
    });
  });

  it('sends the last acknowledged cursor from the journal', async () => {
    journal.startRun(2);
    for (let i = 0; i < 5; i += 1) {
      journal.append(
        channelEvent(
          'BRIDGE_STARTED',
          { resumed: false, resume_from: null },
          new Date(),
        ),
        null,
      );
    }
    journal.flush();
    journal.ack({ run: 2, seq: 5 });

    connect();
    await panel.waitFor(() => panel.framesOf(SERVER_ID, 'hello').length > 0);
    expect(panel.framesOf(SERVER_ID, 'hello')[0].acked).toEqual({
      run: 2,
      seq: 5,
    });
  });
});
