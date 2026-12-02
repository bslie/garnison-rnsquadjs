import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EVENTS } from '../constants';
import { createFakeState } from '../test/fakes';
import autoUpdateMods from './autoupdatemods';
import { registerBridge, type BridgeApi } from './panel-bridge/api';
import type {
  MaintenanceCancel,
  MaintenancePlan,
} from './panel-bridge/protocol';

const SERVER = 'server-1';

let ready: string[];
let connected: boolean;
let planHandlers: Array<(plan: MaintenancePlan) => void>;
let cancelHandlers: Array<(cancel: MaintenanceCancel) => void>;
let unregister: () => void;
let dispose: Array<() => void>;

const api: BridgeApi = {
  isConnected: () => connected,
  stateSync: () => {},
  maintenanceReady: (planId) => {
    if (!connected) return false;
    ready.push(planId);
    return true;
  },
  restartRequest: () => true,
  onMaintenancePlan: (callback) => {
    planHandlers.push(callback);
    return () => {
      planHandlers = planHandlers.filter((h) => h !== callback);
    };
  },
  onMaintenanceCancel: (callback) => {
    cancelHandlers.push(callback);
    return () => {
      cancelHandlers = cancelHandlers.filter((h) => h !== callback);
    };
  },
  currentMatchId: () => null,
};

const plan = (overrides: Partial<MaintenancePlan> = {}): MaintenancePlan => ({
  plan_id: 'plan-1',
  reasons: ['mods'],
  mode: 'round_end',
  force_at: '2026-03-02T00:30:00.000Z',
  broadcast_message: null,
  ...overrides,
});

const start = () => {
  const f = createFakeState();
  Object.assign(f.state, { serverId: SERVER });
  void autoUpdateMods.setup({
    state: f.state,
    options: autoUpdateMods.optionsSchema!.parse({}),
    logger: f.state.logger,
    registerDisposable: (d) =>
      dispose.push(typeof d === 'function' ? d : () => d.dispose()),
  });
  const send = (p: MaintenancePlan) => planHandlers.forEach((h) => h(p));
  const cancel = (planId: string) =>
    cancelHandlers.forEach((h) => h({ plan_id: planId }));
  return { ...f, send, cancel };
};

beforeEach(() => {
  ready = [];
  connected = true;
  planHandlers = [];
  cancelHandlers = [];
  dispose = [];
  unregister = registerBridge(SERVER, api);
});

afterEach(() => {
  dispose.forEach((d) => d());
  unregister();
});

describe('autoUpdateMods', () => {
  it('waits for the end of the round before reporting ready', () => {
    const f = start();
    f.send(plan());
    expect(ready).toEqual([]);
    f.listener.emit(EVENTS.ROUND_ENDED, {});
    expect(ready).toEqual(['plan-1']);
    f.listener.emit(EVENTS.ROUND_ENDED, {});
    expect(ready).toEqual(['plan-1']);
  });

  it('reports ready at once in now mode', () => {
    const f = start();
    f.send(plan({ mode: 'now' }));
    expect(ready).toEqual(['plan-1']);
    f.listener.emit(EVENTS.ROUND_ENDED, {});
    expect(ready).toEqual(['plan-1']);
  });

  it('drops a cancelled plan', () => {
    const f = start();
    f.send(plan());
    f.cancel('plan-1');
    f.listener.emit(EVENTS.ROUND_ENDED, {});
    expect(ready).toEqual([]);
  });

  it('answers every waiting plan at the end of the round', () => {
    const f = start();
    f.send(plan({ plan_id: 'a' }));
    f.send(plan({ plan_id: 'b' }));
    f.cancel('a');
    f.listener.emit(EVENTS.ROUND_ENDED, {});
    expect(ready).toEqual(['b']);
  });

  it('broadcasts the message once and issues no kill or compose command', () => {
    const f = start();
    f.send(plan({ broadcast_message: 'Restart after this round' }));
    f.send(plan({ broadcast_message: 'Restart after this round' }));
    f.listener.emit(EVENTS.ROUND_ENDED, {});
    expect(f.commands).toEqual(['AdminBroadcast Restart after this round']);
  });

  it('does not broadcast when the plan has no message', () => {
    const f = start();
    f.send(plan());
    expect(f.commands).toEqual([]);
  });

  it('keeps the plan when the panel is unreachable and retries at the next round end', () => {
    const f = start();
    connected = false;
    f.send(plan({ mode: 'now' }));
    expect(ready).toEqual([]);
    connected = true;
    f.listener.emit(EVENTS.ROUND_ENDED, {});
    expect(ready).toEqual(['plan-1']);
  });

  it('stops following plans after dispose', () => {
    const f = start();
    dispose.forEach((d) => d());
    expect(planHandlers).toEqual([]);
    f.listener.emit(EVENTS.ROUND_ENDED, {});
    expect(ready).toEqual([]);
  });
});
