import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backfill } from '../../plugins/panel-bridge/backfill';
import { channelEvent, Journal } from '../../plugins/panel-bridge/journal';
import type { BridgeEvent } from '../../plugins/panel-bridge/protocol';

const SERVER_ID = '8f0d4c2e-1b7a-4c9e-a3d5-6e2f0b9c1a47';

let root: string;
let journal: Journal;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rnsq-'));
  journal = Journal.open({
    dir: root,
    serverId: SERVER_ID,
    flushIntervalMs: 3_600_000,
  });
  journal.startRun(1);
});

afterEach(() => {
  journal.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function fill(count: number): void {
  for (let i = 0; i < count; i += 1) {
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
}

const sizeOf = (chunk: BridgeEvent[]) =>
  Buffer.byteLength(JSON.stringify(chunk));

describe('backfill', () => {
  it('streams every event after the cursor in order', async () => {
    fill(1200);
    const seqs: number[] = [];

    for await (const chunk of backfill(
      journal,
      { run: 1, seq: 200 },
      { chunkBytes: 20_000 },
    )) {
      seqs.push(...chunk.map((event) => event.seq));
    }

    expect(seqs).toEqual(Array.from({ length: 1000 }, (_, i) => i + 201));
  });

  it('lets other timers run while it streams', async () => {
    fill(8000);
    let fired = false;
    const firedBeforeChunk: boolean[] = [];

    for await (const chunk of backfill(journal, null)) {
      if (firedBeforeChunk.length === 0) {
        setTimeout(() => {
          fired = true;
        }, 0);
      }
      firedBeforeChunk.push(fired);
      expect(chunk.length).toBeGreaterThan(0);
    }

    expect(firedBeforeChunk.length).toBeGreaterThan(4);
    expect(firedBeforeChunk.at(-1)).toBe(true);
  });

  describe('rate limit', () => {
    const rate = 100_000;

    function clock() {
      let time = 0;
      const sleeps: number[] = [];
      return {
        sleeps,
        now: () => time,
        elapsed: () => time,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          time += ms;
        },
      };
    }

    it('keeps the average rate at the limit after the first second of budget', async () => {
      fill(2000);
      const fake = clock();
      let bytes = 0;
      let firstSleepAt: number | null = null;

      for await (const chunk of backfill(journal, null, {
        maxBytesPerSecond: rate,
        chunkBytes: 20_000,
        now: fake.now,
        sleep: async (ms) => {
          firstSleepAt ??= bytes;
          await fake.sleep(ms);
        },
      })) {
        bytes += sizeOf(chunk);
      }

      expect(bytes).toBeGreaterThan(2 * rate);
      expect(firstSleepAt).toBeGreaterThan(rate - 20_000);
      const minimum = ((bytes - rate) / rate) * 1000;
      expect(fake.elapsed()).toBeGreaterThanOrEqual(minimum - 1);
      expect(fake.elapsed()).toBeLessThanOrEqual(minimum + fake.sleeps.length);
    });

    it('does not wait without a limit', async () => {
      fill(2000);
      const fake = clock();

      for await (const chunk of backfill(journal, null, {
        chunkBytes: 20_000,
        now: fake.now,
        sleep: fake.sleep,
      })) {
        expect(chunk.length).toBeGreaterThan(0);
      }

      expect(fake.sleeps).toEqual([]);
    });
  });
});
