import type { PendingEvent } from './journal';

const FOB_RADIO_PREFIX = 'BP_FOBRadio';

/**
 * Derives destruction events from damage events. Health is tracked per
 * instance: a vehicle or a FOB radio that reaches zero health emits one
 * `VEHICLE_DESTROYED` or `FOB_DESTROYED` event, and later hits on it emit
 * nothing. The health table is cleared on `NEW_GAME` because the server
 * recreates every actor when a match starts.
 */
export class DestructionDeriver {
  private readonly health = new Map<string, number>();

  /**
   * Returns `events` with each derived event placed right after the damage
   * event it comes from. The derived event copies that event's time, context
   * and data.
   */
  apply(events: readonly PendingEvent[]): PendingEvent[] {
    const out: PendingEvent[] = [];
    for (const event of events) {
      out.push(event);
      if (event.event_type === 'NEW_GAME') {
        this.health.clear();
      } else if (event.event_type === 'VEHICLE_DAMAGED') {
        const key = `vehicle:${event.data.vehicle}`;
        if (this.crossed(key, event.data.damage, event.data.health_remaining)) {
          out.push({
            ...event,
            event_type: 'VEHICLE_DESTROYED',
            data: { ...event.data },
          } as PendingEvent);
        }
      } else if (
        event.event_type === 'DEPLOYABLE_DAMAGED' &&
        event.data.deployable.startsWith(FOB_RADIO_PREFIX)
      ) {
        const key = `deployable:${event.data.deployable}`;
        if (this.crossed(key, event.data.damage, event.data.health_remaining)) {
          out.push({
            ...event,
            event_type: 'FOB_DESTROYED',
            data: { ...event.data },
          } as PendingEvent);
        }
      }
    }
    return out;
  }

  /**
   * Records the health after a hit and tells whether the hit took the
   * instance from above zero to zero or below. An instance seen for the first
   * time has its previous health inferred from the hit: `remaining + damage`.
   */
  private crossed(key: string, damage: number, remaining: number): boolean {
    if (!Number.isFinite(remaining)) return false;
    const before = this.health.get(key) ?? remaining + damage;
    this.health.set(key, remaining);
    return before > 0 && remaining <= 0;
  }
}
