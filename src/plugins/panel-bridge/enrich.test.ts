import type {
  TAdminAction,
  TAdminBroadcast,
  TCaptureZone,
  TDeployableDamaged,
  TEacAction,
  TFobPlaced,
  TMapMarkerPlaced,
  TMatchResult,
  TNewGame,
  TPlayerConnected,
  TPlayerDamaged,
  TPlayerDied,
  TPlayerDisconnected,
  TPlayerPossess,
  TPlayerRespawn,
  TPlayerRevived,
  TPlayerUnpossess,
  TPlayerWounded,
  TRallyPlaced,
  TRoundEnded,
  TRoundTickets,
  TSquadCreated,
  TTickRate,
  TVehicleDamaged,
  TVehicleSeatChange,
} from 'squad-logs';
import { LogsReaderEvents } from 'squad-logs';
import type {
  TChatMessage,
  TPlayerBanned,
  TPlayerKicked,
  TPlayerWarned,
  TPossessedAdminCamera,
  TUnPossessedAdminCamera,
} from 'squad-rcon';
import { RconEvents } from 'squad-rcon';
import { describe, expect, it } from 'vitest';
import { EVENTS } from '../../constants';
import type { TPlayer } from '../../types';
import {
  MAPPED_SOURCE_EVENTS,
  Roster,
  RoundResults,
  toPendingEvents,
  type EnrichEnv,
  type EnrichSource,
} from './enrich';
import type { PendingEvent } from './journal';
import { MatchTracker } from './match-tracker';
import type { BridgeEvent, EventType } from './protocol';

const STEAM_A = '76561198000000001';
const STEAM_B = '76561198000000002';
const STEAM_T1 = '76561198000000003';
const STEAM_T2 = '76561198000000004';
const EOS_A = 'a'.repeat(32);
const EOS_B = 'b'.repeat(32);
const EOS_T1 = 'c'.repeat(32);
const EOS_T2 = 'd'.repeat(32);
const MATCH = '0192f000-0000-7000-8000-0000000000aa';
const TIME = '2026.03.01-12.00.00:123';
const AT = '2026-03-01T12:00:00.123Z';
const NOW = new Date('2026-03-01T12:30:00.000Z');
const RCON_AT = '2026-03-01T12:10:00.000Z';
const rcon = {
  raw: 'raw rcon line 203.0.113.7',
  time: new Date(RCON_AT),
};
const base = { raw: 'raw log line 203.0.113.7', time: TIME, chainID: '1' };

const alice: TPlayer = {
  name: 'Alice',
  eosID: EOS_A,
  steamID: STEAM_A,
  teamID: '1',
  squadID: '2',
  role: 'USA_Rifleman_01',
  isLeader: false,
  possess: 'BP_Soldier_USA_C_1',
  playerController: 'BP_PlayerController_C_1',
};
const bob: TPlayer = {
  name: 'Bob',
  eosID: EOS_B,
  steamID: STEAM_B,
  teamID: '2',
  squadID: null,
  role: 'RGF_Medic_01',
  isLeader: true,
};
const twin = (steamID: string, eosID: string): TPlayer => ({
  name: 'Twin',
  eosID,
  steamID,
  teamID: '1',
  squadID: null,
  role: 'USA_Rifleman_01',
  isLeader: false,
});

function env(overrides: Partial<EnrichEnv> = {}): EnrichEnv {
  const roster = new Roster();
  roster.replace([alice, bob, twin(STEAM_T1, EOS_T1), twin(STEAM_T2, EOS_T2)]);
  const matches = new MatchTracker();
  matches.restore(MATCH);
  return {
    matches,
    roster,
    rounds: new RoundResults(),
    backfill: false,
    now: NOW,
    ...overrides,
  };
}

function run(source: EnrichSource, e: EnrichEnv = env()): PendingEvent[] {
  return toPendingEvents(source, e);
}

function stamp(event: PendingEvent) {
  return { run: 1, seq: 1, ...event } satisfies BridgeEvent;
}

const ALICE_CTX = {
  steam_id: STEAM_A,
  eos_id: EOS_A,
  team_id: 1,
  squad_id: 2,
  match_id: MATCH,
  backfill: false,
};

type Row = {
  name: string;
  source: EnrichSource;
  type: EventType;
  data: object;
  at?: string;
  ip?: string | null;
  ctx?: object;
};

const DROPPED = [
  EVENTS.CAPTURE_ZONE_NEUTRALIZED,
  EVENTS.DEPLOYABLE_SPAWNED,
  EVENTS.GRENADE_SPAWNED,
  EVENTS.EXPLOSIVE_DAMAGED,
  EVENTS.PLAYER_ACCEPTING_CONNECTION,
  EVENTS.PLAYER_SUICIDE,
  EVENTS.ROUND_WINNER,
  EVENTS.ROUND_SUMMARY,
  EVENTS.PLAYER_STATE_CHANGED,
  EVENTS.NEXT_LAYER_SET,
  EVENTS.LIST_TEAMS,
  EVENTS.LIST_PLAYERS,
  EVENTS.LIST_SQUADS,
  EVENTS.SHOW_CURRENT_MAP,
  EVENTS.SHOW_NEXT_MAP,
  EVENTS.SHOW_SERVER_INFO,
  EVENTS.UPDATED_PLAYERS,
  EVENTS.UPDATED_SQUADS,
  EVENTS.PLAYER_LEADER_CHANGED,
];

const rows: Row[] = [
  {
    name: 'connect',
    source: {
      event: EVENTS.PLAYER_CONNECTED,
      data: {
        ...base,
        playerController: 'BP_PlayerController_C_1',
        ip: '203.0.113.7',
        eosID: EOS_A,
        steamID: STEAM_A,
        event: EVENTS.PLAYER_CONNECTED,
      } satisfies TPlayerConnected,
    },
    type: 'PLAYER_CONNECTED',
    data: { name: 'Alice' },
    ip: '203.0.113.7',
    ctx: ALICE_CTX,
  },
  {
    name: 'disconnect',
    source: {
      event: EVENTS.PLAYER_DISCONNECTED,
      data: {
        ...base,
        ip: '203.0.113.7',
        eosID: EOS_A,
        playerController: 'BP_PlayerController_C_1',
        event: EVENTS.PLAYER_DISCONNECTED,
      } satisfies TPlayerDisconnected,
    },
    type: 'PLAYER_DISCONNECTED',
    data: { name: 'Alice' },
    ctx: ALICE_CTX,
  },
  {
    name: 'possess an infantry pawn',
    source: {
      event: EVENTS.PLAYER_POSSESS,
      data: {
        ...base,
        name: 'Alice',
        eosID: EOS_A,
        steamID: STEAM_A,
        possessClassname: 'BP_Soldier_USA_C_7',
        pawn: STEAM_A,
        event: EVENTS.PLAYER_POSSESS,
      } satisfies TPlayerPossess,
    },
    type: 'PLAYER_POSSESS',
    data: { pawn_kind: 'infantry', pawn_class: 'BP_Soldier_USA_C_7' },
    ctx: ALICE_CTX,
  },
  {
    name: 'possess an emplacement',
    source: {
      event: EVENTS.PLAYER_POSSESS,
      data: {
        ...base,
        name: 'Alice',
        eosID: EOS_A,
        steamID: STEAM_A,
        possessClassname: 'BP_Emplacement_HMG_C_3',
        pawn: STEAM_A,
        event: EVENTS.PLAYER_POSSESS,
      } satisfies TPlayerPossess,
    },
    type: 'PLAYER_POSSESS',
    data: { pawn_kind: 'emplacement', pawn_class: 'BP_Emplacement_HMG_C_3' },
  },
  {
    name: 'unpossess',
    source: {
      event: EVENTS.PLAYER_UNPOSSESS,
      data: {
        ...base,
        name: 'Alice',
        eosID: EOS_A,
        steamID: STEAM_A,
        event: EVENTS.PLAYER_UNPOSSESS,
      } satisfies TPlayerUnpossess,
    },
    type: 'PLAYER_UNPOSSESS',
    data: { pawn_kind: 'infantry', pawn_class: 'BP_Soldier_USA_C_1' },
    ctx: ALICE_CTX,
  },
  {
    name: 'enter a seat',
    source: {
      event: EVENTS.VEHICLE_SEAT_CHANGE,
      data: {
        ...base,
        action: 'enter',
        name: 'Alice',
        eosID: EOS_A,
        steamID: STEAM_A,
        vehicle: 'BP_MRAP_C_2',
        seatNumber: '2',
        event: EVENTS.VEHICLE_SEAT_CHANGE,
      } satisfies TVehicleSeatChange,
    },
    type: 'VEHICLE_SEAT_ENTERED',
    data: { vehicle: 'BP_MRAP_C_2', seat: '2', seat_actor: 'unknown' },
    ctx: {
      ...ALICE_CTX,
      participants: [
        {
          role: 'crew',
          steam_id: STEAM_A,
          vehicle: 'BP_MRAP_C_2',
          seat: '2',
        },
      ],
    },
  },
  {
    name: 'exit a seat',
    source: {
      event: EVENTS.VEHICLE_SEAT_CHANGE,
      data: {
        ...base,
        action: 'exit',
        name: 'Alice',
        eosID: EOS_A,
        steamID: STEAM_A,
        vehicle: 'BP_MRAP_C_2',
        seatNumber: '2',
        event: EVENTS.VEHICLE_SEAT_CHANGE,
      } satisfies TVehicleSeatChange,
    },
    type: 'VEHICLE_SEAT_EXITED',
    data: { vehicle: 'BP_MRAP_C_2', seat: '2', seat_actor: 'unknown' },
  },
  {
    name: 'respawn',
    source: {
      event: EVENTS.PLAYER_RESPAWN,
      data: {
        ...base,
        playerController: 'BP_PlayerController_C_1',
        spawn: 'BP_Spawn_C_1',
        role: 'USA_Medic_01',
        event: EVENTS.PLAYER_RESPAWN,
      } satisfies TPlayerRespawn,
    },
    type: 'PLAYER_RESPAWN',
    data: { kit: 'USA_Medic_01' },
    ctx: ALICE_CTX,
  },
  {
    name: 'damage between teams',
    source: {
      event: EVENTS.PLAYER_DAMAGED,
      data: {
        ...base,
        victimName: 'Bob',
        damage: 25.5,
        attackerName: 'Alice',
        attackerEOSID: EOS_A,
        attackerSteamID: STEAM_A,
        attackerController: 'BP_PlayerController_C_1',
        weapon: 'BP_M4_C_1',
        event: EVENTS.PLAYER_DAMAGED,
      } satisfies TPlayerDamaged,
    },
    type: 'PLAYER_DAMAGED',
    data: {
      weapon: 'BP_M4_C_1',
      damage: 25.5,
      attacker_vehicle: null,
      attacker_pawn: null,
      victim_vehicle: null,
      cause_kind: 'player',
    },
    ctx: {
      steam_id: STEAM_B,
      team_id: 2,
      teamkill: false,
      participants: [
        { role: 'attacker', steam_id: STEAM_A, team_id: 1, squad_id: 2 },
        { role: 'victim', steam_id: STEAM_B, team_id: 2, squad_id: null },
      ],
    },
  },
  {
    name: 'wound without a weapon',
    source: {
      event: EVENTS.PLAYER_WOUNDED,
      data: {
        ...base,
        victimName: 'Bob',
        damage: 90,
        attackerPlayerController: 'BP_PlayerController_C_1',
        attackerEOSID: EOS_A,
        attackerSteamID: STEAM_A,
        weapon: 'nullptr',
        event: EVENTS.PLAYER_WOUNDED,
      } satisfies TPlayerWounded,
    },
    type: 'PLAYER_WOUNDED',
    data: {
      weapon: null,
      damage: 90,
      attacker_vehicle: null,
      attacker_pawn: null,
      victim_vehicle: null,
      cause_kind: 'player',
    },
  },
  {
    name: 'death',
    source: {
      event: EVENTS.PLAYER_DIED,
      data: {
        ...base,
        woundTime: TIME,
        victimName: 'Bob',
        damage: 90,
        attackerPlayerController: 'BP_PlayerController_C_1',
        attackerEOSID: EOS_A,
        attackerSteamID: STEAM_A,
        weapon: 'BP_M4_C_1',
        event: EVENTS.PLAYER_DIED,
      } satisfies TPlayerDied,
    },
    type: 'PLAYER_DIED',
    data: {
      weapon: 'BP_M4_C_1',
      damage: 90,
      attacker_vehicle: null,
      attacker_pawn: null,
      victim_vehicle: null,
      cause_kind: 'player',
      resolved_weapon: 'unknown',
    },
  },
  {
    name: 'revive',
    source: {
      event: EVENTS.PLAYER_REVIVED,
      data: {
        ...base,
        reviverName: 'Bob',
        reviverEOSID: EOS_B,
        reviverSteamID: STEAM_B,
        victimName: 'Alice',
        victimEOSID: EOS_A,
        victimSteamID: STEAM_A,
        event: EVENTS.PLAYER_REVIVED,
      } satisfies TPlayerRevived,
    },
    type: 'PLAYER_REVIVED',
    data: {},
    ctx: {
      ...ALICE_CTX,
      participants: [
        { role: 'medic', steam_id: STEAM_B },
        { role: 'revived', steam_id: STEAM_A },
      ],
    },
  },
  {
    name: 'vehicle damage',
    source: {
      event: EVENTS.VEHICLE_DAMAGED,
      data: {
        ...base,
        victimVehicle: 'BP_MRAP_C_2',
        damage: 120,
        attackerVehicle: 'BP_Tank_C_1',
        attackerName: 'Alice',
        attackerEOSID: EOS_A,
        attackerSteamID: STEAM_A,
        healthRemaining: '380.5',
        event: EVENTS.VEHICLE_DAMAGED,
      } satisfies TVehicleDamaged,
    },
    type: 'VEHICLE_DAMAGED',
    data: {
      vehicle: 'BP_MRAP_C_2',
      vehicle_actor: 'unknown',
      vehicle_team: null,
      causer: 'Alice',
      damage_type: null,
      damage: 120,
      health_remaining: 380.5,
      attacker_vehicle: 'BP_Tank_C_1',
    },
    ctx: { ...ALICE_CTX, participants: [{ role: 'attacker' }] },
  },
  {
    name: 'deployable damage resolved by id',
    source: {
      event: EVENTS.DEPLOYABLE_DAMAGED,
      data: {
        ...base,
        deployable: 'BP_FOBRadio_C_1',
        damage: 50,
        weapon: 'BP_RPG_C_1',
        name: 'Alice',
        eosID: EOS_A,
        steamID: STEAM_A,
        healthRemaining: '0',
        event: EVENTS.DEPLOYABLE_DAMAGED,
      } satisfies TDeployableDamaged,
    },
    type: 'DEPLOYABLE_DAMAGED',
    data: {
      deployable: 'BP_FOBRadio_C_1',
      deployable_actor: 'unknown',
      team: 1,
      causer: 'BP_RPG_C_1',
      damage_type: null,
      damage: 50,
      health_remaining: 0,
    },
    ctx: ALICE_CTX,
  },
  {
    name: 'deployable damage resolved by nickname',
    source: {
      event: EVENTS.DEPLOYABLE_DAMAGED,
      data: {
        ...base,
        deployable: 'BP_FOBRadio_C_1',
        damage: 50,
        weapon: 'BP_RPG_C_1',
        name: 'Bob',
        eosID: '',
        steamID: '',
        healthRemaining: '12',
        event: EVENTS.DEPLOYABLE_DAMAGED,
      } satisfies TDeployableDamaged,
    },
    type: 'DEPLOYABLE_DAMAGED',
    data: { team: 2, health_remaining: 12 },
    ctx: { steam_id: STEAM_B },
  },
  {
    name: 'FOB',
    source: {
      event: EVENTS.FOB_PLACED,
      data: {
        ...base,
        teamID: '1',
        x: '1',
        y: '2',
        z: '3',
        radioId: 'BP_FOBRadio_C_9',
        isMain: false,
        event: EVENTS.FOB_PLACED,
      } satisfies TFobPlaced,
    },
    type: 'FOB_BUILT',
    data: {
      deployable: 'FOB',
      deployable_actor: 'BP_FOBRadio_C_9',
      team: 1,
      causer: null,
      damage_type: null,
      damage: 0,
      health_remaining: 0,
    },
  },
  {
    name: 'main base',
    source: {
      event: EVENTS.FOB_PLACED,
      data: {
        ...base,
        teamID: '2',
        x: '1',
        y: '2',
        z: '3',
        isMain: true,
        event: EVENTS.FOB_PLACED,
      } satisfies TFobPlaced,
    },
    type: 'FOB_BUILT',
    data: { deployable: 'FOB_Main', deployable_actor: 'unknown', team: 2 },
  },
  {
    name: 'rally',
    source: {
      event: EVENTS.RALLY_PLACED,
      data: {
        ...base,
        teamID: '1',
        x: '1',
        y: '2',
        z: '3',
        event: EVENTS.RALLY_PLACED,
      } satisfies TRallyPlaced,
    },
    type: 'RALLY_PLACED',
    data: { deployable: 'Rally', team: 1 },
  },
  {
    name: 'captured zone',
    source: {
      event: EVENTS.CAPTURE_ZONE_CAPTURED,
      data: {
        ...base,
        flagName: 'Mill',
        teamID: 2,
        previousTeamID: null,
        event: EVENTS.CAPTURE_ZONE_CAPTURED,
      } satisfies TCaptureZone,
    },
    type: 'FLAG_CAPTURED',
    data: { objective: 'Mill', team: 2 },
  },
  {
    name: 'map marker',
    source: {
      event: EVENTS.MAP_MARKER_PLACED,
      data: {
        ...base,
        name: 'Alice',
        eosID: EOS_A,
        steamID: STEAM_A,
        epicID: null,
        teamID: 1,
        markerTeamID: 1,
        markerType: 'Attack',
        x: 1,
        y: 2,
        z: 3,
        event: EVENTS.MAP_MARKER_PLACED,
      } satisfies TMapMarkerPlaced,
    },
    type: 'MARKER_PLACED',
    data: { marker_type: 'Attack' },
    ctx: ALICE_CTX,
  },
  {
    name: 'new game',
    source: {
      event: EVENTS.NEW_GAME,
      data: {
        ...base,
        dlc: 'None',
        mapClassname: 'Narva',
        layerClassname: 'Narva_AAS_v1',
        event: EVENTS.NEW_GAME,
      } satisfies TNewGame,
    },
    type: 'NEW_GAME',
    data: {
      layer: 'Narva_AAS_v1',
      map: 'Narva',
      game_mode: 'AAS',
      teams: [],
    },
    ctx: { backfill: false },
  },
  {
    name: 'tick rate',
    source: {
      event: EVENTS.TICK_RATE,
      data: {
        ...base,
        tickRate: 38.5,
        event: EVENTS.TICK_RATE,
      } satisfies TTickRate,
    },
    type: 'TICK_RATE',
    data: { tick_rate: 38.5 },
  },
  {
    name: 'admin broadcast',
    source: {
      event: EVENTS.ADMIN_BROADCAST,
      data: {
        ...base,
        message: 'Restart soon',
        from: 'RCON',
        event: EVENTS.ADMIN_BROADCAST,
      } satisfies TAdminBroadcast,
    },
    type: 'ADMIN_BROADCAST',
    data: { message: 'Restart soon' },
  },
  {
    name: 'admin action on a player',
    source: {
      event: EVENTS.ADMIN_ACTION,
      data: {
        ...base,
        action: 'kick',
        eosID: EOS_B,
        steamID: STEAM_B,
        name: 'Bob',
        reason: 'AFK',
        event: EVENTS.ADMIN_ACTION,
      } satisfies TAdminAction,
    },
    type: 'ADMIN_ACTION',
    data: {
      action: 'kick',
      target: { steam_id: STEAM_B, eos_id: EOS_B },
      details: 'AFK',
    },
    ctx: { steam_id: STEAM_B },
  },
  {
    name: 'EAC action',
    source: {
      event: EVENTS.EAC_ACTION,
      data: {
        ...base,
        client: 'x',
        action: 'kick',
        actionReason: 'Cheating',
        details: 'd',
        event: EVENTS.EAC_ACTION,
      } satisfies TEacAction,
    },
    type: 'EAC_ACTION',
    data: { action: 'kick', reason: 'Cheating' },
  },
  {
    name: 'chat',
    source: {
      event: EVENTS.CHAT_MESSAGE,
      data: {
        ...rcon,
        chat: 'ChatTeam',
        eosID: EOS_A,
        steamID: STEAM_A,
        name: 'Alice',
        message: 'hello',
      } satisfies TChatMessage,
    },
    type: 'CHAT_MESSAGE',
    data: { channel: 'team', name: 'Alice', message: 'hello' },
    at: RCON_AT,
    ctx: ALICE_CTX,
  },
  {
    name: 'warning',
    source: {
      event: EVENTS.PLAYER_WARNED,
      data: {
        ...rcon,
        reason: 'Stop',
        name: 'Bob',
      } satisfies TPlayerWarned,
    },
    type: 'PLAYER_WARNED',
    data: { message: 'Stop' },
    at: RCON_AT,
    ctx: { steam_id: STEAM_B, by: null },
  },
  {
    name: 'kick',
    source: {
      event: EVENTS.PLAYER_KICKED,
      data: {
        ...rcon,
        playerID: '4',
        eosID: EOS_B,
        steamID: STEAM_B,
        name: 'Bob',
      } satisfies TPlayerKicked,
    },
    type: 'PLAYER_KICKED',
    data: { reason: '' },
    at: RCON_AT,
    ctx: { steam_id: STEAM_B },
  },
  {
    name: 'ban with a length',
    source: {
      event: EVENTS.PLAYER_BANNED,
      data: {
        ...rcon,
        playerID: '4',
        steamID: STEAM_B,
        name: 'Bob',
        interval: '2d',
      } satisfies TPlayerBanned,
    },
    type: 'PLAYER_BANNED',
    data: { reason: '', duration_minutes: 2880 },
    at: RCON_AT,
    ctx: { steam_id: STEAM_B },
  },
  {
    name: 'permanent ban',
    source: {
      event: EVENTS.PLAYER_BANNED,
      data: {
        ...rcon,
        playerID: '4',
        steamID: STEAM_B,
        name: 'Bob',
        interval: '0',
      } satisfies TPlayerBanned,
    },
    type: 'PLAYER_BANNED',
    data: { reason: '' },
    at: RCON_AT,
  },
  {
    name: 'admin camera entered',
    source: {
      event: EVENTS.POSSESSED_ADMIN_CAMERA,
      data: {
        ...rcon,
        eosID: EOS_A,
        steamID: STEAM_A,
        name: 'Alice',
      } satisfies TPossessedAdminCamera,
    },
    type: 'ADMIN_CAMERA',
    data: { entered: true },
    at: RCON_AT,
    ctx: ALICE_CTX,
  },
  {
    name: 'admin camera left',
    source: {
      event: EVENTS.UNPOSSESSED_ADMIN_CAMERA,
      data: {
        ...rcon,
        eosID: EOS_A,
        steamID: STEAM_A,
        name: 'Alice',
      } satisfies TUnPossessedAdminCamera,
    },
    type: 'ADMIN_CAMERA',
    data: { entered: false },
    at: RCON_AT,
  },
  {
    name: 'squad created from a log line',
    source: {
      event: EVENTS.SQUAD_CREATED,
      data: {
        ...base,
        name: 'Alice',
        eosID: EOS_A,
        steamID: STEAM_A,
        squadID: '3',
        squadName: 'Able',
        teamName: 'Team 1',
        event: EVENTS.SQUAD_CREATED,
      } satisfies TSquadCreated,
    },
    type: 'SQUAD_CREATED',
    data: { team_id: 1, squad_id: 3, name: 'Able' },
    ctx: ALICE_CTX,
  },
  {
    name: 'squad created over RCON',
    source: {
      event: EVENTS.SQUAD_CREATED,
      data: {
        ...rcon,
        name: 'Bob',
        eosID: EOS_B,
        steamID: STEAM_B,
        squadID: '1',
        squadName: 'Baker',
        teamName: 'Team 2',
      },
    },
    type: 'SQUAD_CREATED',
    data: { team_id: 2, squad_id: 1, name: 'Baker' },
    at: RCON_AT,
  },
  {
    name: 'administrators',
    source: {
      event: EVENTS.UPDATED_ADMINS,
      data: {
        [STEAM_A]: { Admin: true, Moderator: true },
        [EOS_B]: { Admin: true },
        'not-an-id': { Admin: true },
      },
    },
    type: 'UPDATED_ADMINS',
    data: {
      admins: [
        { player: { steam_id: STEAM_A, eos_id: null }, group: 'Admin' },
        { player: { steam_id: STEAM_A, eos_id: null }, group: 'Moderator' },
        { player: { steam_id: null, eos_id: EOS_B }, group: 'Admin' },
      ],
    },
    at: NOW.toISOString(),
  },
  {
    name: 'team change',
    source: {
      event: EVENTS.PLAYER_TEAM_CHANGED,
      data: { player: alice, oldTeamID: '2', newTeamID: '1' },
    },
    type: 'PLAYER_TEAM_CHANGED',
    data: { from_team: 2, to_team: 1 },
    at: NOW.toISOString(),
    ctx: ALICE_CTX,
  },
  {
    name: 'squad change out of a squad',
    source: {
      event: EVENTS.PLAYER_SQUAD_CHANGED,
      data: { player: alice, oldSquadID: '2', newSquadID: null },
    },
    type: 'PLAYER_SQUAD_CHANGED',
    data: { team_id: 1, from_squad: 2 },
    at: NOW.toISOString(),
  },
  {
    name: 'role change',
    source: {
      event: EVENTS.PLAYER_ROLE_CHANGED,
      data: {
        player: bob,
        oldRole: 'RGF_Rifleman_01',
        newRole: 'RGF_Medic_01',
        isLeader: true,
      },
    },
    type: 'PLAYER_ROLE_CHANGED',
    data: { kit: 'RGF_Medic_01', is_squad_leader: true },
    at: NOW.toISOString(),
    ctx: { steam_id: STEAM_B },
  },
];

describe('toPendingEvents', () => {
  it.each(rows)('maps $name', (row) => {
    const events = run(row.source);

    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event.event_type).toBe(row.type);
    expect(event.data).toMatchObject(row.data);
    expect(event.ip).toBe(row.ip ?? null);
    expect(event.event_at).toBe(row.at ?? AT);
    expect(event.ctx).toMatchObject(row.ctx ?? { match_id: MATCH });
    expect(stamp(event).seq).toBe(1);
  });

  it('strips the raw line and moves the IP out of data', () => {
    for (const row of rows) {
      const [event] = run(row.source);
      const text = JSON.stringify(event);
      expect(text).not.toContain('raw log line');
      expect(JSON.stringify(event.data)).not.toContain('203.0.113.7');
    }
  });

  it('covers every event type the sources can produce', () => {
    const produced = new Set(rows.map((row) => row.type));
    const expected: EventType[] = [
      'PLAYER_CONNECTED',
      'PLAYER_DISCONNECTED',
      'PLAYER_POSSESS',
      'PLAYER_UNPOSSESS',
      'VEHICLE_SEAT_ENTERED',
      'VEHICLE_SEAT_EXITED',
      'PLAYER_RESPAWN',
      'PLAYER_TEAM_CHANGED',
      'PLAYER_SQUAD_CHANGED',
      'PLAYER_ROLE_CHANGED',
      'PLAYER_DAMAGED',
      'PLAYER_WOUNDED',
      'PLAYER_DIED',
      'PLAYER_REVIVED',
      'VEHICLE_DAMAGED',
      'DEPLOYABLE_DAMAGED',
      'FOB_BUILT',
      'RALLY_PLACED',
      'FLAG_CAPTURED',
      'MARKER_PLACED',
      'SQUAD_CREATED',
      'NEW_GAME',
      'TICK_RATE',
      'CHAT_MESSAGE',
      'PLAYER_WARNED',
      'PLAYER_KICKED',
      'PLAYER_BANNED',
      'ADMIN_BROADCAST',
      'ADMIN_ACTION',
      'ADMIN_CAMERA',
      'EAC_ACTION',
      'UPDATED_ADMINS',
    ];
    expect([...produced].sort()).toEqual([...expected].sort());
  });

  it('marks events read during the log catch-up', () => {
    const [event] = run(rows[0].source, env({ backfill: true }));
    expect(event.ctx.backfill).toBe(true);
  });

  it('drops the source events that have no bridge event', () => {
    for (const event of DROPPED) {
      expect(MAPPED_SOURCE_EVENTS).not.toContain(event);
      expect(run({ event, data: { ...base } })).toEqual([]);
    }
  });

  it('accounts for every log and RCON event name', () => {
    const everyName = [
      ...Object.values(LogsReaderEvents),
      ...Object.values(RconEvents),
    ];
    const unaccounted = everyName.filter(
      (name) => !MAPPED_SOURCE_EVENTS.includes(name) && !DROPPED.includes(name),
    );
    expect(unaccounted).toEqual([]);
  });

  it('gives no ids and an unknown cause for an ambiguous nickname', () => {
    const [event] = run({
      event: EVENTS.PLAYER_DAMAGED,
      data: {
        ...base,
        victimName: 'Twin',
        damage: 10,
        attackerName: 'Alice',
        attackerEOSID: EOS_A,
        attackerSteamID: STEAM_A,
        attackerController: 'BP_PlayerController_C_1',
        weapon: 'BP_M4_C_1',
        event: EVENTS.PLAYER_DAMAGED,
      } satisfies TPlayerDamaged,
    });
    expect(event.data).toMatchObject({ cause_kind: 'unknown' });
    expect(event.ctx).toMatchObject({
      steam_id: null,
      eos_id: null,
      teamkill: null,
    });
    expect(event.ctx.participants[1]).toMatchObject({
      role: 'victim',
      steam_id: null,
      eos_id: null,
    });
  });

  it('gives an unknown cause when the attacker is not a player', () => {
    const [event] = run({
      event: EVENTS.PLAYER_DIED,
      data: {
        ...base,
        woundTime: TIME,
        victimName: 'Bob',
        damage: 100,
        attackerPlayerController: 'nullptr',
        attackerEOSID: 'nullptr',
        attackerSteamID: 'nullptr',
        weapon: 'BP_Fall',
        event: EVENTS.PLAYER_DIED,
      } satisfies TPlayerDied,
    });
    expect(event.data).toMatchObject({ cause_kind: 'unknown' });
    expect(event.ctx.participants[0]).toMatchObject({
      role: 'attacker',
      steam_id: null,
    });
  });

  it('marks a suicide and a teamkill', () => {
    const death = (attacker: TPlayer, victim: TPlayer) =>
      run({
        event: EVENTS.PLAYER_DIED,
        data: {
          ...base,
          woundTime: TIME,
          victimName: victim.name,
          damage: 100,
          attackerPlayerController: 'BP_PlayerController_C_1',
          attackerEOSID: attacker.eosID,
          attackerSteamID: attacker.steamID,
          weapon: 'BP_M4_C_1',
          event: EVENTS.PLAYER_DIED,
        } satisfies TPlayerDied,
      })[0];

    const suicide = death(alice, alice);
    expect(suicide.data).toMatchObject({ cause_kind: 'suicide' });
    expect(suicide.ctx.teamkill).toBe(false);

    const teammate: TPlayer = { ...bob, teamID: '1' };
    const e = env();
    e.roster.upsert(teammate);
    const [teamkill] = toPendingEvents(
      {
        event: EVENTS.PLAYER_DIED,
        data: {
          ...base,
          woundTime: TIME,
          victimName: 'Bob',
          damage: 100,
          attackerPlayerController: 'BP_PlayerController_C_1',
          attackerEOSID: EOS_A,
          attackerSteamID: STEAM_A,
          weapon: 'BP_M4_C_1',
          event: EVENTS.PLAYER_DIED,
        } satisfies TPlayerDied,
      },
      e,
    );
    expect(teamkill.ctx.teamkill).toBe(true);
  });

  it('keeps ids from the line for a player the roster does not know', () => {
    const [event] = run(
      {
        event: EVENTS.PLAYER_CONNECTED,
        data: {
          ...base,
          playerController: 'BP_PlayerController_C_9',
          ip: '203.0.113.9',
          eosID: 'e'.repeat(32),
          steamID: '76561198000000009',
          event: EVENTS.PLAYER_CONNECTED,
        } satisfies TPlayerConnected,
      },
      env(),
    );
    expect(event.ctx).toMatchObject({
      steam_id: '76561198000000009',
      team_id: null,
    });
    expect(event.data).toEqual({ name: '' });
  });

  describe('vehicle lines', () => {
    const possess = (raw: string) =>
      ({
        event: EVENTS.PLAYER_POSSESS,
        data: {
          ...base,
          raw,
          name: 'Alice',
          eosID: EOS_A,
          steamID: STEAM_A,
          possessClassname: 'BP_MRAP_C_2',
          pawn: STEAM_A,
          event: EVENTS.PLAYER_POSSESS,
        } satisfies TPlayerPossess,
      }) satisfies EnrichSource;

    it('turns a possess line with "Entered Vehicle" into no possess event', () => {
      expect(
        run(possess('OnPossess(): PC=Alice Entered Vehicle Pawn=x')),
      ).toEqual([]);
    });

    it('gives only the seat event for an entered vehicle', () => {
      const types = [
        possess('OnPossess(): PC=Alice Entered Vehicle Pawn=x'),
        rows.find((row) => row.type === 'VEHICLE_SEAT_ENTERED')!.source,
      ].flatMap((source) => run(source).map((e) => e.event_type));
      expect(types).toEqual(['VEHICLE_SEAT_ENTERED']);
    });

    it('turns an unpossess line with "Exited Vehicle" into no unpossess event', () => {
      expect(
        run({
          event: EVENTS.PLAYER_UNPOSSESS,
          data: {
            ...base,
            raw: 'OnUnPossess(): PC=Alice Exited Vehicle Pawn=x',
            name: 'Alice',
            eosID: EOS_A,
            steamID: STEAM_A,
            event: EVENTS.PLAYER_UNPOSSESS,
          } satisfies TPlayerUnpossess,
        }),
      ).toEqual([]);
    });
  });

  describe('match', () => {
    it('starts a match on NEW_GAME and stamps later events with it', () => {
      const e = env();
      const [game] = toPendingEvents(
        rows.find((r) => r.type === 'NEW_GAME')!.source,
        e,
      );
      expect(game.ctx.match_id).not.toBe(MATCH);
      expect(game.ctx.match_id).toBe(e.matches.current);
      const [tick] = toPendingEvents(
        rows.find((r) => r.type === 'TICK_RATE')!.source,
        e,
      );
      expect(tick.ctx.match_id).toBe(game.ctx.match_id);
    });
  });

  describe('round results', () => {
    const team = (
      id: '1' | '2',
      result: 'won' | 'lost',
      tickets: string,
      event: string,
    ) =>
      ({
        event,
        data: {
          ...base,
          teamID: id,
          team: id,
          faction: 'USA',
          subfaction: 'CombinedArms',
          action: result,
          result,
          tickets,
          layer: 'Narva_AAS_v1',
          level: 'Narva',
          event,
        } satisfies TMatchResult & TRoundTickets,
      }) satisfies EnrichSource;
    const ended = {
      event: EVENTS.ROUND_ENDED,
      data: {
        ...base,
        event: EVENTS.ROUND_ENDED,
      } satisfies TRoundEnded,
    } satisfies EnrichSource;

    it('emits the match result once both teams reported', () => {
      const e = env();
      expect(
        toPendingEvents(team('1', 'won', '120', EVENTS.MATCH_RESULT), e),
      ).toEqual([]);
      const [result] = toPendingEvents(
        team('2', 'lost', '0', EVENTS.MATCH_RESULT),
        e,
      );
      expect(result.event_type).toBe('MATCH_RESULT');
      expect(result.data).toEqual({
        layer: 'Narva_AAS_v1',
        winner_team: 1,
        tickets: [120, 0],
      });
      expect(
        toPendingEvents(team('2', 'lost', '0', EVENTS.MATCH_RESULT), e),
      ).toEqual([]);
    });

    it('fills ROUND_ENDED with the winner and tickets seen before it', () => {
      const e = env();
      toPendingEvents(team('1', 'lost', '0', EVENTS.ROUND_TICKETS), e);
      toPendingEvents(team('2', 'won', '75', EVENTS.ROUND_TICKETS), e);
      const [event] = toPendingEvents(ended, e);
      expect(event.data).toEqual({ winner_team: 2, tickets: [0, 75] });
    });

    it('leaves ROUND_ENDED bare without results', () => {
      const [event] = run(ended);
      expect(event.event_type).toBe('ROUND_ENDED');
      expect(event.data).toEqual({});
    });

    it('does not report a match result without a winner', () => {
      const e = env();
      toPendingEvents(team('1', 'lost', '0', EVENTS.MATCH_RESULT), e);
      expect(
        toPendingEvents(team('2', 'lost', '0', EVENTS.MATCH_RESULT), e),
      ).toEqual([]);
    });
  });
});

describe('Roster', () => {
  it('resolves nicknames, ids and controllers', () => {
    const roster = new Roster();
    roster.replace([alice, twin(STEAM_T1, EOS_T1), twin(STEAM_T2, EOS_T2)]);

    expect(roster.byName('Alice')).toMatchObject({ status: 'found' });
    expect(roster.byName('Twin')).toEqual({ status: 'ambiguous' });
    expect(roster.byName('Nobody')).toEqual({ status: 'missing' });
    expect(roster.byIds(STEAM_A, null)?.name).toBe('Alice');
    expect(roster.byIds(null, EOS_A)?.name).toBe('Alice');
    expect(roster.byIds(null, null)).toBeNull();
    expect(roster.byController('BP_PlayerController_C_1')?.name).toBe('Alice');
    expect(roster.byController(undefined)).toBeNull();
  });

  it('updates, adds and removes players', () => {
    const roster = new Roster();
    roster.replace([alice]);
    roster.upsert({ ...alice, teamID: '2' });
    roster.upsert(bob);
    expect(roster.byIds(STEAM_A, null)?.team_id).toBe(2);
    expect(roster.byIds(STEAM_B, null)?.name).toBe('Bob');

    roster.remove(STEAM_A, null);
    expect(roster.byIds(STEAM_A, null)).toBeNull();
    expect(roster.byIds(STEAM_B, null)).not.toBeNull();
  });

  it('survives a round trip through resume.json and skips shared nicknames', () => {
    const roster = new Roster();
    roster.replace([
      alice,
      bob,
      twin(STEAM_T1, EOS_T1),
      twin(STEAM_T2, EOS_T2),
    ]);

    const saved = JSON.parse(JSON.stringify(roster)) as ReturnType<
      Roster['toJSON']
    >;
    expect(Object.keys(saved).sort()).toEqual(['Alice', 'Bob']);

    const restored = Roster.fromJSON(saved);
    expect(restored.byName('Alice')).toMatchObject({
      status: 'found',
      player: { steam_id: STEAM_A, eos_id: EOS_A, team_id: 1, squad_id: 2 },
    });
    expect(restored.byName('Twin')).toEqual({ status: 'missing' });
  });

  it('replaces the players when a saved roster is loaded', () => {
    const roster = Roster.fromJSON({
      Old: { steam_id: STEAM_A, eos_id: EOS_A, team_id: 1, squad_id: null },
    });

    roster.load({
      Bob: { steam_id: STEAM_B, eos_id: EOS_B, team_id: 2, squad_id: null },
    });

    expect(roster.byName('Old')).toEqual({ status: 'missing' });
    expect(roster.byName('Bob').status).toBe('found');
  });

  it('resolves catch-up lines from a restored roster', () => {
    const roster = Roster.fromJSON({
      Bob: { steam_id: STEAM_B, eos_id: EOS_B, team_id: 2, squad_id: null },
    });
    const [event] = run(
      {
        event: EVENTS.PLAYER_WARNED,
        data: {
          ...rcon,
          reason: 'Stop',
          name: 'Bob',
        } satisfies TPlayerWarned,
      },
      env({ roster, backfill: true }),
    );
    expect(event.ctx).toMatchObject({
      steam_id: STEAM_B,
      team_id: 2,
      backfill: true,
    });
  });
});
