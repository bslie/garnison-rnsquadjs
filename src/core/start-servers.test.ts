import { describe, expect, it, vi } from 'vitest';
import { TConfig } from '../types';
import { startServers } from './start-servers';

const config = (slot: string): TConfig =>
  ({ slot, serverId: `server-${slot}` }) as TConfig;

describe('startServers', () => {
  it('starts every server without waiting for a slow one', async () => {
    const started: string[] = [];
    let releaseSlow: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const pending = startServers(
      [config('1'), config('2'), config('3')],
      async (c) => {
        if (c.slot === '1') await slow;
        started.push(c.slot);
      },
      vi.fn(),
    );

    await vi.waitFor(() => expect(started).toEqual(['2', '3']));
    releaseSlow();
    const result = await pending;

    expect(started).toEqual(['2', '3', '1']);
    expect(result.started.map((c) => c.slot)).toEqual(['1', '2', '3']);
    expect(result.failed).toEqual([]);
  });

  it('reports each failure with its config and keeps the others', async () => {
    const onError = vi.fn();
    const boom = new Error('RCON unreachable');

    const result = await startServers(
      [config('1'), config('2')],
      async (c) => {
        if (c.slot === '1') throw boom;
      },
      onError,
    );

    expect(result.started.map((c) => c.slot)).toEqual(['2']);
    expect(result.failed.map((c) => c.slot)).toEqual(['1']);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(config('1'), boom);
  });
});
