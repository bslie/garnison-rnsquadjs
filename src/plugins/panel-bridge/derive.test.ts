import type { TDeployableDamaged, TNewGame, TVehicleDamaged } from 'squad-logs';
import { describe, expect, it } from 'vitest';
import { EVENTS } from '../../constants';
import { DestructionDeriver } from './derive';
import {
  Roster,
  RoundResults,
  toPendingEvents,
  type EnrichEnv,
} from './enrich';
import type { PendingEvent } from './journal';
import { MatchTracker } from './match-tracker';

const TIME = '2026.03.01-12.00.00:000';

function env(): EnrichEnv {
  return {
    matches: new MatchTracker(),
    roster: new Roster(),
    rounds: new RoundResults(),
    backfill: false,
    now: new Date('2026-03-01T12:00:00Z'),
  };
}

function vehicleDamage(
  vehicle: string,
  damage: number,
  healthRemaining: string,
): PendingEvent[] {
  return toPendingEvents(
    {
      event: EVENTS.VEHICLE_DAMAGED,
      data: {
        raw: '',
        time: TIME,
        chainID: '1',
        victimVehicle: vehicle,
        damage,
        attackerVehicle: 'BP_Tank_C_1',
        attackerName: 'Alice',
        attackerEOSID: '',
        attackerSteamID: '',
        healthRemaining,
        event: EVENTS.VEHICLE_DAMAGED,
      } satisfies TVehicleDamaged,
    },
    env(),
  );
}

function deployableDamage(
  deployable: string,
  damage: number,
  healthRemaining: string,
): PendingEvent[] {
  return toPendingEvents(
    {
      event: EVENTS.DEPLOYABLE_DAMAGED,
      data: {
        raw: '',
        time: TIME,
        chainID: '1',
        deployable,
        damage,
        weapon: 'BP_RPG_C_1',
        name: 'Alice',
        eosID: '',
        steamID: '',
        healthRemaining,
        event: EVENTS.DEPLOYABLE_DAMAGED,
      } satisfies TDeployableDamaged,
    },
    env(),
  );
}

function newGame(): PendingEvent[] {
  return toPendingEvents(
    {
      event: EVENTS.NEW_GAME,
      data: {
        raw: '',
        time: TIME,
        chainID: '1',
        dlc: 'None',
        mapClassname: 'Narva',
        layerClassname: 'Narva_AAS_v1',
        event: EVENTS.NEW_GAME,
      } satisfies TNewGame,
    },
    env(),
  );
}

const types = (events: readonly PendingEvent[]) =>
  events.map((event) => event.event_type);

describe('DestructionDeriver', () => {
  it('emits one VEHICLE_DESTROYED when health crosses zero', () => {
    const out = new DestructionDeriver().apply([
      ...vehicleDamage('BP_MRAP_C_2', 100, '400'),
      ...vehicleDamage('BP_MRAP_C_2', 400, '0'),
    ]);

    expect(types(out)).toEqual([
      'VEHICLE_DAMAGED',
      'VEHICLE_DAMAGED',
      'VEHICLE_DESTROYED',
    ]);
    expect(out[2]).toMatchObject({
      event_at: out[1].event_at,
      ctx: out[1].ctx,
      data: out[1].data,
    });
  });

  it('does not repeat the event on further damage to a destroyed vehicle', () => {
    const out = new DestructionDeriver().apply([
      ...vehicleDamage('BP_MRAP_C_2', 400, '0'),
      ...vehicleDamage('BP_MRAP_C_2', 50, '-50'),
    ]);

    expect(
      types(out).filter((type) => type === 'VEHICLE_DESTROYED'),
    ).toHaveLength(1);
  });

  it('tracks each vehicle on its own', () => {
    const out = new DestructionDeriver().apply([
      ...vehicleDamage('BP_MRAP_C_2', 400, '0'),
      ...vehicleDamage('BP_Tank_C_1', 100, '300'),
    ]);

    expect(types(out)).toEqual([
      'VEHICLE_DAMAGED',
      'VEHICLE_DESTROYED',
      'VEHICLE_DAMAGED',
    ]);
  });

  it('infers the health before the first hit from the hit itself', () => {
    const destroyed = new DestructionDeriver().apply(
      vehicleDamage('BP_MRAP_C_2', 500, '0'),
    );
    const unhurt = new DestructionDeriver().apply(
      vehicleDamage('BP_MRAP_C_2', 0, '0'),
    );

    expect(types(destroyed)).toEqual(['VEHICLE_DAMAGED', 'VEHICLE_DESTROYED']);
    expect(types(unhurt)).toEqual(['VEHICLE_DAMAGED']);
  });

  it('derives FOB_DESTROYED only from a FOB radio', () => {
    const out = new DestructionDeriver().apply([
      ...deployableDamage('BP_FOBRadio_C_1', 300, '0'),
      ...deployableDamage('BP_Ammobox_C_1', 300, '0'),
    ]);

    expect(types(out)).toEqual([
      'DEPLOYABLE_DAMAGED',
      'FOB_DESTROYED',
      'DEPLOYABLE_DAMAGED',
    ]);
    expect(out[1].data).toEqual(out[0].data);
  });

  it('forgets the health of every actor on NEW_GAME', () => {
    const out = new DestructionDeriver().apply([
      ...vehicleDamage('BP_MRAP_C_2', 400, '0'),
      ...newGame(),
      ...vehicleDamage('BP_MRAP_C_2', 10, '0'),
    ]);

    expect(types(out)).toEqual([
      'VEHICLE_DAMAGED',
      'VEHICLE_DESTROYED',
      'NEW_GAME',
      'VEHICLE_DAMAGED',
      'VEHICLE_DESTROYED',
    ]);
  });
});
