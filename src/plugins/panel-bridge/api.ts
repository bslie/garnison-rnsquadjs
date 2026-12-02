import type { BridgeClient } from './client';
import type { MatchTracker } from './match-tracker';
import type {
  MaintenanceCancel,
  MaintenancePlan,
  RestartReason,
  StateSyncKind,
} from './protocol';
import type { StateSyncQueue, SyncDataOf } from './state-sync';

/** What plugins may use of the panel bridge of their server. */
export type BridgeApi = {
  /** Whether a bridge connection is ready right now. */
  isConnected(): boolean;
  /**
   * Queues a `state_sync` for the panel. `scope` is the match id, period key
   * or week id the data belongs to; it is part of the idempotency key.
   */
  stateSync<K extends StateSyncKind>(
    kind: K,
    scope: string,
    data: SyncDataOf<K>,
  ): void;
  /** Tells the panel the server is ready for the planned maintenance. */
  maintenanceReady(planId: string): boolean;
  /** Asks the panel to restart the server. */
  restartRequest(reason: RestartReason): boolean;
  /** Subscribes to maintenance plans; returns the unsubscribe function. */
  onMaintenancePlan(callback: (plan: MaintenancePlan) => void): () => void;
  /** Subscribes to cancelled plans; returns the unsubscribe function. */
  onMaintenanceCancel(
    callback: (cancel: MaintenanceCancel) => void,
  ): () => void;
  /** The match in progress, `null` before one is known. */
  currentMatchId(): string | null;
};

/** Parts a {@link BridgeApi} is built from. */
export type BridgeApiSources = {
  client: BridgeClient;
  queue: StateSyncQueue;
  matches: MatchTracker;
};

/**
 * Builds the API of one server and connects the queue to the client: frames
 * are sent again on every `ready` and removed on `state_sync_ack`.
 */
export function createBridgeApi({
  client,
  queue,
  matches,
}: BridgeApiSources): BridgeApi {
  client.on('ready', () => queue.resume());
  client.on('state_sync_ack', (frame) =>
    queue.acknowledge(frame.idempotency_key),
  );
  return {
    isConnected: () => client.state === 'ready',
    stateSync: (kind, scope, data) => {
      queue.enqueue(kind, scope, data);
    },
    maintenanceReady: (planId) =>
      client.send({ type: 'maintenance_ready', plan_id: planId }),
    restartRequest: (reason) =>
      client.send({ type: 'restart_request', reason }),
    onMaintenancePlan: (callback) => client.on('maintenance_plan', callback),
    onMaintenanceCancel: (callback) =>
      client.on('maintenance_cancel', callback),
    currentMatchId: () => matches.current,
  };
}

const bridges = new Map<string, BridgeApi>();

/** Makes the bridge of `serverId` available to plugins; returns its removal. */
export function registerBridge(serverId: string, api: BridgeApi): () => void {
  bridges.set(serverId, api);
  return () => {
    if (bridges.get(serverId) === api) bridges.delete(serverId);
  };
}

/** The bridge of `serverId`, or `undefined` when panelBridge is disabled. */
export function getBridge(serverId: string): BridgeApi | undefined {
  return bridges.get(serverId);
}
