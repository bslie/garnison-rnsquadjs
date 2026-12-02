import { describe, expect, it, vi } from 'vitest';
import { createFakeState, makePlayer } from '../test/fakes';
import { type ExecuteReport, wrapStateForPlugin } from './execute-hook';

describe('wrapStateForPlugin', () => {
  it('reports a successful mutating command with the plugin name', async () => {
    const { state, commands } = createFakeState();
    const sink = vi.fn<(report: ExecuteReport) => void>();
    const view = wrapStateForPlugin(state, 'seeding', sink);

    await view.execute('AdminBroadcast hello');

    expect(commands).toEqual(['AdminBroadcast hello']);
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledWith({
      plugin: 'seeding',
      command: 'AdminBroadcast hello',
      ok: true,
    });
  });

  it('reports a failed command with its error and rethrows it', async () => {
    const { state } = createFakeState();
    state.execute = () => Promise.reject(new Error('connection reset'));
    const sink = vi.fn<(report: ExecuteReport) => void>();
    const view = wrapStateForPlugin(state, 'autoban', sink);

    await expect(view.execute('AdminKick 1 bye')).rejects.toThrow(
      'connection reset',
    );

    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledWith({
      plugin: 'autoban',
      command: 'AdminKick 1 bye',
      ok: false,
      error: 'connection reset',
    });
  });

  it('wraps rcon.execute the same way as execute', async () => {
    const { state, commands } = createFakeState();
    const sink = vi.fn<(report: ExecuteReport) => void>();
    const view = wrapStateForPlugin(state, 'votemap', sink);

    await view.rcon.execute('AdminEndMatch');

    expect(commands).toEqual(['AdminEndMatch']);
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledWith({
      plugin: 'votemap',
      command: 'AdminEndMatch',
      ok: true,
    });
  });

  it('passes read-only polls through without reporting them', async () => {
    const { state, commands } = createFakeState();
    const sink = vi.fn<(report: ExecuteReport) => void>();
    const view = wrapStateForPlugin(state, 'rns', sink);

    await view.execute('ListPlayers');
    await view.execute('ShowCurrentMap');
    await view.rcon.execute('ShowNextMap');

    expect(commands).toEqual(['ListPlayers', 'ShowCurrentMap', 'ShowNextMap']);
    expect(sink).not.toHaveBeenCalled();
  });

  it('reads and writes the live state through the view', () => {
    const { state } = createFakeState();
    const view = wrapStateForPlugin(state, 'rns', vi.fn());

    expect(view.players).toBe(state.players);

    state.players = [makePlayer({ name: 'Later' })];
    expect(view.players?.[0].name).toBe('Later');

    view.tickRate = 40;
    expect(state.tickRate).toBe(40);
  });

  it('keeps the shared state unwrapped for core updaters', async () => {
    const { state, commands } = createFakeState();
    const sink = vi.fn<(report: ExecuteReport) => void>();
    wrapStateForPlugin(state, 'rns', sink);

    await state.execute('AdminBroadcast core');

    expect(commands).toEqual(['AdminBroadcast core']);
    expect(sink).not.toHaveBeenCalled();
  });

  it('attributes commands to the plugin whose view sent them', async () => {
    const { state } = createFakeState();
    const sink = vi.fn<(report: ExecuteReport) => void>();
    const first = wrapStateForPlugin(state, 'first', sink);
    const second = wrapStateForPlugin(state, 'second', sink);

    await first.execute('AdminEndMatch');
    await second.execute('AdminRestartMatch');

    expect(sink.mock.calls.map(([report]) => report.plugin)).toEqual([
      'first',
      'second',
    ]);
  });
});
