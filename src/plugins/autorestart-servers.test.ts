import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVENTS } from '../constants';
import { createFakeState, makePlayer } from '../test/fakes';
import autorestartServers from './autorestart-servers';
import { registerBridge, type BridgeApi } from './panel-bridge/api';

const stamps = vi.hoisted(() => ({
  last: 0,
  created: [] as number[],
}));

vi.mock('../rnsdb', () => ({
  getTimeStampForRestartServer: () => Promise.resolve(stamps.last),
  createTimeStampForRestartServer: (id: number) => {
    stamps.created.push(id);
    return Promise.resolve();
  },
}));

const SERVER = 'server-1';
const DAY = 86_400_000;

let requests: string[];
let connected: boolean;
let unregister: () => void;
let dispose: Array<() => void>;

const api = (): BridgeApi => ({
  isConnected: () => connected,
  stateSync: () => {},
  maintenanceReady: () => true,
  restartRequest: (reason) => {
    requests.push(reason);
    return true;
  },
  onMaintenancePlan: () => () => {},
  onMaintenanceCancel: () => () => {},
  currentMatchId: () => null,
});

const start = () => {
  const f = createFakeState({ id: 7 });
  Object.assign(f.state, { serverId: SERVER });
  void autorestartServers.setup({
    state: f.state,
    options: { emptyGraceMs: 1000, minUptimeMs: DAY },
    logger: f.state.logger,
    registerDisposable: (d) =>
      dispose.push(typeof d === 'function' ? d : () => d.dispose()),
  });
  const update = async (count: number) => {
    f.state.players = Array.from({ length: count }, () => makePlayer());
    f.listener.emit(EVENTS.UPDATED_PLAYERS, f.state.players);
    await vi.advanceTimersByTimeAsync(0);
  };
  return { ...f, update };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10 * DAY);
  stamps.last = 8 * DAY;
  stamps.created = [];
  requests = [];
  connected = true;
  dispose = [];
  unregister = registerBridge(SERVER, api());
});

afterEach(() => {
  dispose.forEach((d) => d());
  unregister();
  vi.useRealTimers();
});

describe('autorestartServers', () => {
  it('asks the panel for a daily restart once the server stays empty', async () => {
    const f = start();
    await f.update(0);
    expect(requests).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests).toEqual(['daily']);
    expect(stamps.created).toEqual([7]);
    expect(f.commands).toEqual([]);
  });

  it('does nothing when a player joins during the grace period', async () => {
    const f = start();
    await f.update(0);
    await f.update(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(requests).toEqual([]);
  });

  it('does nothing before the minimum uptime has passed', async () => {
    stamps.last = 10 * DAY - 1000;
    const f = start();
    await f.update(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(requests).toEqual([]);
  });

  it('postpones the restart while the panel is not connected', async () => {
    connected = false;
    const f = start();
    await f.update(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests).toEqual([]);
    expect(stamps.created).toEqual([]);

    connected = true;
    await f.update(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests).toEqual(['daily']);
  });
});
