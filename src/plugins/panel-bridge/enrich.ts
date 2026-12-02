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
import type {
  TChatMessage,
  TPlayerBanned,
  TPlayerKicked,
  TPlayerWarned,
  TPossessedAdminCamera,
  TUnPossessedAdminCamera,
} from 'squad-rcon';
import { EVENTS } from '../../constants';
import type {
  TAdmin,
  TPlayer,
  TPlayerRoleChanged,
  TPlayerSquadChanged,
  TPlayerTeamChanged,
} from '../../types';
import type { PendingEvent, RosterEntry } from './journal';
import type { MatchTracker } from './match-tracker';
import type {
  AdminEntry,
  CauseKind,
  ChatChannel,
  EventCtx,
  EventData,
  EventType,
  Participant,
  ParticipantRole,
  PawnKind,
  PlayerRef,
} from './protocol';

const MINUTES_PER_UNIT: Readonly<Record<string, number>> = {
  m: 1,
  h: 60,
  d: 24 * 60,
  w: 7 * 24 * 60,
  M: 30 * 24 * 60,
};

const LOG_TIME =
  /^(\d{4})\.(\d{2})\.(\d{2})-(\d{2})\.(\d{2})\.(\d{2}):(\d{3})$/;
const STEAM_ID = /^\d{17}$/;
const EOS_ID = /^[0-9a-f]{32}$/i;

/** A player as the enricher knows them. */
export type PlayerInfo = {
  name: string | null;
  steam_id: string | null;
  eos_id: string | null;
  team_id: number | null;
  squad_id: number | null;
  kit: string | null;
  /** Class of the pawn the player possesses, when known. */
  pawn: string | null;
  /** Player controller name, when known. */
  controller: string | null;
};

/** Result of resolving a player by the nickname written in a log line. */
export type NameLookup =
  | { status: 'found'; player: PlayerInfo }
  | { status: 'ambiguous' }
  | { status: 'missing' };

/** Empty ids and the placeholders the log uses for "nobody" become `null`. */
function cleanId(value: string | null | undefined): string | null {
  if (!value || value === 'nullptr' || value === 'INVALID') return null;
  return value;
}

function toNumber(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

const EMPTY_PLAYER: PlayerInfo = {
  name: null,
  steam_id: null,
  eos_id: null,
  team_id: null,
  squad_id: null,
  kit: null,
  pawn: null,
  controller: null,
};

/** The player as the bridge describes them; `null` where the server has no value. */
export function fromState(player: TPlayer): PlayerInfo {
  return {
    name: player.name || null,
    steam_id: cleanId(player.steamID),
    eos_id: cleanId(player.eosID),
    team_id: toNumber(player.teamID),
    squad_id: toNumber(player.squadID),
    kit: player.role || null,
    pawn: player.possess ?? null,
    controller: player.playerController ?? null,
  };
}

function sameIds(a: PlayerInfo, b: PlayerInfo): boolean {
  if (a.steam_id !== null && b.steam_id !== null) {
    return a.steam_id === b.steam_id;
  }
  return a.eos_id !== null && a.eos_id === b.eos_id;
}

/**
 * Who is on the server. Live events resolve players from the state kept by
 * the core; during the log catch-up the roster restored from `resume.json`
 * and the snapshots read since take that place.
 */
export class Roster {
  private players: PlayerInfo[] = [];

  /** Replaces the roster with a full player list. */
  replace(players: readonly TPlayer[]): void {
    this.players = players.map(fromState);
  }

  /** Adds a player or updates the one with the same ids. */
  upsert(player: TPlayer): void {
    const info = fromState(player);
    const at = this.players.findIndex((known) => sameIds(known, info));
    if (at === -1) this.players.push(info);
    else this.players[at] = info;
  }

  /** Removes the player with these ids. */
  remove(steamId: string | null, eosId: string | null): void {
    const gone: PlayerInfo = {
      ...EMPTY_PLAYER,
      steam_id: cleanId(steamId),
      eos_id: cleanId(eosId),
    };
    this.players = this.players.filter((known) => !sameIds(known, gone));
  }

  /** Finds a player by Steam or EOS id. */
  byIds(steamId: string | null, eosId: string | null): PlayerInfo | null {
    const probe: PlayerInfo = {
      ...EMPTY_PLAYER,
      steam_id: cleanId(steamId),
      eos_id: cleanId(eosId),
    };
    if (probe.steam_id === null && probe.eos_id === null) return null;
    return this.players.find((known) => sameIds(known, probe)) ?? null;
  }

  /** Finds a player by player controller name. */
  byController(controller: string | null | undefined): PlayerInfo | null {
    if (!controller) return null;
    return (
      this.players.find((known) => known.controller === controller) ?? null
    );
  }

  /** Resolves a nickname; a nickname shared by several players is ambiguous. */
  byName(name: string): NameLookup {
    const matches = this.players.filter((known) => known.name === name);
    if (matches.length === 1) return { status: 'found', player: matches[0] };
    return { status: matches.length === 0 ? 'missing' : 'ambiguous' };
  }

  /** Entries for `resume.json`; players whose nickname is shared are left out. */
  toJSON(): Record<string, RosterEntry> {
    const counts = new Map<string, number>();
    for (const known of this.players) {
      if (known.name !== null) {
        counts.set(known.name, (counts.get(known.name) ?? 0) + 1);
      }
    }
    const entries: Record<string, RosterEntry> = {};
    for (const known of this.players) {
      if (known.name === null || counts.get(known.name) !== 1) continue;
      entries[known.name] = {
        steam_id: known.steam_id,
        eos_id: known.eos_id,
        team_id: known.team_id,
        squad_id: known.squad_id,
      };
    }
    return entries;
  }

  /** Replaces the roster with entries saved by {@link Roster.toJSON}. */
  load(entries: Record<string, RosterEntry>): void {
    this.players = Object.entries(entries).map(([name, entry]) => ({
      ...EMPTY_PLAYER,
      ...entry,
      name,
    }));
  }

  /** Rebuilds a roster saved by {@link Roster.toJSON}. */
  static fromJSON(entries: Record<string, RosterEntry>): Roster {
    const roster = new Roster();
    roster.load(entries);
    return roster;
  }
}

/**
 * Collects the per-team result lines of a finished match. The lines arrive
 * one team at a time, so the match result and the round summary are only
 * known once both teams were seen.
 */
export class RoundResults {
  private layer: string | null = null;
  private teams = new Map<number, { won: boolean; tickets: number }>();
  private reported = false;

  /** Forgets the previous match. */
  reset(): void {
    this.layer = null;
    this.teams.clear();
    this.reported = false;
  }

  /** Records one team's line; a different layer starts over. */
  record(layer: string, team: number, won: boolean, tickets: number): void {
    if (this.layer !== layer) {
      this.reset();
      this.layer = layer;
    }
    this.teams.set(team, { won, tickets });
  }

  /** The winner and both ticket counts, once a winner and both teams are known. */
  get outcome(): { winner: number; tickets: [number, number] } | null {
    const first = this.teams.get(1);
    const second = this.teams.get(2);
    if (!first || !second || first.won === second.won) return null;
    return {
      winner: first.won ? 1 : 2,
      tickets: [first.tickets, second.tickets],
    };
  }

  /** Marks the result as sent; `false` if it already was. */
  claim(): boolean {
    if (this.reported) return false;
    this.reported = true;
    return true;
  }
}

/** One event as the core hands it over. */
export type EnrichSource = {
  /** Event name: a `squad-logs`, `squad-rcon` or core event. */
  event: string;
  data: unknown;
};

/** What the mapping needs besides the event itself. */
export type EnrichEnv = {
  matches: MatchTracker;
  roster: Roster;
  rounds: RoundResults;
  /** `true` while lines missed during downtime are read. */
  backfill: boolean;
  /** Time for events that carry none (RCON and core events). */
  now: Date;
};

type Handler = (data: unknown, env: EnrichEnv) => PendingEvent[];
type DataOf<T extends EventType> = Extract<
  EventData,
  { event_type: T }
>['data'];

function handler<T>(fn: (data: T, env: EnrichEnv) => PendingEvent[]): Handler {
  return fn as Handler;
}

/**
 * Parses a Squad log timestamp (`2026.03.01-12.00.00:123`, UTC); RCON events
 * carry the `Date` they were received at.
 */
export function logTime(time: string | Date, fallback: Date): Date {
  if (time instanceof Date) {
    return Number.isNaN(time.getTime()) ? fallback : time;
  }
  const parts = LOG_TIME.exec(time);
  if (parts) {
    const [year, month, day, hour, minute, second, ms] = parts
      .slice(1)
      .map(Number);
    return new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
  }
  const parsed = Date.parse(time);
  return Number.isNaN(parsed) ? fallback : new Date(parsed);
}

/** Context of an event about `subject`, with the current match and catch-up flag. */
export function eventCtx(
  env: EnrichEnv,
  subject: PlayerInfo | null,
  rest: Partial<EventCtx> = {},
): EventCtx {
  return {
    match_id: env.matches.current,
    steam_id: subject?.steam_id ?? null,
    eos_id: subject?.eos_id ?? null,
    team_id: subject?.team_id ?? null,
    squad_id: subject?.squad_id ?? null,
    participants: [],
    teamkill: null,
    by: null,
    backfill: env.backfill,
    ...rest,
  };
}

/** Builds one journal event; the caller supplies the time and the context. */
export function pending<T extends EventType>(
  type: T,
  data: DataOf<T>,
  at: Date,
  ctx: EventCtx,
  ip: string | null = null,
): PendingEvent {
  return {
    event_at: at.toISOString(),
    ctx,
    ip,
    event_type: type,
    data,
  } as PendingEvent;
}

function participant(
  role: ParticipantRole,
  player: PlayerInfo | null,
  extra: Partial<Pick<Participant, 'vehicle' | 'seat'>> = {},
): Participant {
  return {
    role,
    steam_id: player?.steam_id ?? null,
    eos_id: player?.eos_id ?? null,
    team_id: player?.team_id ?? null,
    squad_id: player?.squad_id ?? null,
    kit: player?.kit ?? null,
    vehicle: null,
    seat: null,
    ...extra,
  };
}

/** A player named by ids in the line, joined with what the roster knows. */
function byIds(
  env: EnrichEnv,
  steamId: string | null | undefined,
  eosId: string | null | undefined,
): PlayerInfo | null {
  const steam = cleanId(steamId);
  const eos = cleanId(eosId);
  if (steam === null && eos === null) return null;
  return (
    env.roster.byIds(steam, eos) ?? {
      ...EMPTY_PLAYER,
      steam_id: steam,
      eos_id: eos,
    }
  );
}

/** A player named only by nickname; ambiguous or unknown nicknames have no ids. */
function byName(env: EnrichEnv, name: string): PlayerInfo | null {
  const found = env.roster.byName(name);
  return found.status === 'found' ? found.player : null;
}

function playerRef(player: PlayerInfo | null): PlayerRef {
  return { steam_id: player?.steam_id ?? null, eos_id: player?.eos_id ?? null };
}

type CombatLine = {
  time: string;
  victimName: string;
  damage: number;
  attackerEOSID: string;
  attackerSteamID: string;
  weapon: string;
};

/** Victim, attacker and the fields the three combat events share. */
function combat(line: CombatLine, env: EnrichEnv) {
  const victim = byName(env, line.victimName);
  const attacker = byIds(env, line.attackerSteamID, line.attackerEOSID);
  let causeKind: CauseKind = 'unknown';
  let teamkill: boolean | null = null;
  if (victim && attacker) {
    if (sameIds(victim, attacker)) {
      causeKind = 'suicide';
      teamkill = false;
    } else {
      causeKind = 'player';
      teamkill =
        victim.team_id !== null && attacker.team_id !== null
          ? victim.team_id === attacker.team_id
          : null;
    }
  }
  return {
    at: logTime(line.time, env.now),
    ctx: eventCtx(env, victim, {
      teamkill,
      participants: [
        participant('attacker', attacker),
        participant('victim', victim),
      ],
    }),
    data: {
      damage: line.damage,
      attacker_vehicle: null,
      attacker_pawn: null,
      victim_vehicle: null,
      cause_kind: causeKind,
    },
  };
}

const connected = handler((d: TPlayerConnected, env) => {
  const player = byIds(env, d.steamID, d.eosID);
  return [
    pending(
      'PLAYER_CONNECTED',
      { name: player?.name ?? '' },
      logTime(d.time, env.now),
      eventCtx(env, player),
      cleanId(d.ip),
    ),
  ];
});

const disconnected = handler((d: TPlayerDisconnected, env) => {
  const player = byIds(env, null, d.eosID);
  return [
    pending(
      'PLAYER_DISCONNECTED',
      { name: player?.name ?? '' },
      logTime(d.time, env.now),
      eventCtx(env, player),
    ),
  ];
});

function pawnKind(pawnClass: string): PawnKind {
  if (/emplacement/i.test(pawnClass)) return 'emplacement';
  if (/deployable|deployed|placeable/i.test(pawnClass)) return 'deployable';
  return 'infantry';
}

const possess = handler((d: TPlayerPossess, env) => {
  if (/Entered Vehicle/.test(d.raw)) return [];
  const player = byIds(env, d.steamID, d.eosID);
  return [
    pending(
      'PLAYER_POSSESS',
      {
        pawn_kind: pawnKind(d.possessClassname),
        pawn_class: d.possessClassname,
      },
      logTime(d.time, env.now),
      eventCtx(env, player),
    ),
  ];
});

const unpossess = handler((d: TPlayerUnpossess, env) => {
  if (/Exited Vehicle/.test(d.raw)) return [];
  const player = byIds(env, d.steamID, d.eosID);
  const pawnClass = player?.pawn ?? 'unknown';
  return [
    pending(
      'PLAYER_UNPOSSESS',
      { pawn_kind: pawnKind(pawnClass), pawn_class: pawnClass },
      logTime(d.time, env.now),
      eventCtx(env, player),
    ),
  ];
});

const seatChange = handler((d: TVehicleSeatChange, env) => {
  const player = byIds(env, d.steamID, d.eosID);
  const type =
    d.action === 'enter' ? 'VEHICLE_SEAT_ENTERED' : 'VEHICLE_SEAT_EXITED';
  return [
    pending(
      type,
      { vehicle: d.vehicle, seat: d.seatNumber, seat_actor: 'unknown' },
      logTime(d.time, env.now),
      eventCtx(env, player, {
        participants: [
          participant('crew', player, {
            vehicle: d.vehicle,
            seat: d.seatNumber,
          }),
        ],
      }),
    ),
  ];
});

const respawn = handler((d: TPlayerRespawn, env) => {
  const player = env.roster.byController(d.playerController);
  return [
    pending(
      'PLAYER_RESPAWN',
      d.role ? { kit: d.role } : {},
      logTime(d.time, env.now),
      eventCtx(env, player),
    ),
  ];
});

const damaged = handler((d: TPlayerDamaged, env) => {
  const line = combat(d, env);
  return [
    pending(
      'PLAYER_DAMAGED',
      { ...line.data, weapon: d.weapon },
      line.at,
      line.ctx,
    ),
  ];
});

const wounded = handler((d: TPlayerWounded, env) => {
  const line = combat(d, env);
  return [
    pending(
      'PLAYER_WOUNDED',
      { ...line.data, weapon: cleanId(d.weapon) },
      line.at,
      line.ctx,
    ),
  ];
});

const died = handler((d: TPlayerDied, env) => {
  const line = combat(d, env);
  return [
    pending(
      'PLAYER_DIED',
      { ...line.data, weapon: d.weapon, resolved_weapon: 'unknown' },
      line.at,
      line.ctx,
    ),
  ];
});

const revived = handler((d: TPlayerRevived, env) => {
  const medic = byIds(env, d.reviverSteamID, d.reviverEOSID);
  const revivedPlayer = byIds(env, d.victimSteamID, d.victimEOSID);
  return [
    pending(
      'PLAYER_REVIVED',
      {},
      logTime(d.time, env.now),
      eventCtx(env, revivedPlayer, {
        participants: [
          participant('medic', medic),
          participant('revived', revivedPlayer),
        ],
      }),
    ),
  ];
});

const vehicleDamaged = handler((d: TVehicleDamaged, env) => {
  const attacker = byIds(env, d.attackerSteamID, d.attackerEOSID);
  return [
    pending(
      'VEHICLE_DAMAGED',
      {
        vehicle: d.victimVehicle,
        vehicle_actor: 'unknown',
        vehicle_team: null,
        causer: d.attackerName || null,
        damage_type: null,
        damage: d.damage,
        health_remaining: Number(d.healthRemaining),
        attacker_vehicle: cleanId(d.attackerVehicle),
      },
      logTime(d.time, env.now),
      eventCtx(env, attacker, {
        participants: attacker ? [participant('attacker', attacker)] : [],
      }),
    ),
  ];
});

const deployableDamaged = handler((d: TDeployableDamaged, env) => {
  const instigator =
    byIds(env, d.steamID, d.eosID) ?? (d.name ? byName(env, d.name) : null);
  return [
    pending(
      'DEPLOYABLE_DAMAGED',
      {
        deployable: d.deployable,
        deployable_actor: 'unknown',
        team: instigator?.team_id ?? null,
        causer: cleanId(d.weapon),
        damage_type: null,
        damage: d.damage,
        health_remaining: Number(d.healthRemaining),
      },
      logTime(d.time, env.now),
      eventCtx(env, instigator),
    ),
  ];
});

const fobPlaced = handler((d: TFobPlaced, env) => [
  pending(
    'FOB_BUILT',
    {
      deployable: d.isMain ? 'FOB_Main' : 'FOB',
      deployable_actor: d.radioId ?? 'unknown',
      team: toNumber(d.teamID),
      causer: null,
      damage_type: null,
      damage: 0,
      health_remaining: 0,
    },
    logTime(d.time, env.now),
    eventCtx(env, null),
  ),
]);

const rallyPlaced = handler((d: TRallyPlaced, env) => [
  pending(
    'RALLY_PLACED',
    {
      deployable: 'Rally',
      deployable_actor: 'unknown',
      team: toNumber(d.teamID),
      causer: null,
      damage_type: null,
      damage: 0,
      health_remaining: 0,
    },
    logTime(d.time, env.now),
    eventCtx(env, null),
  ),
]);

const flagCaptured = handler((d: TCaptureZone, env) => [
  pending(
    'FLAG_CAPTURED',
    { objective: d.flagName, team: d.teamID },
    logTime(d.time, env.now),
    eventCtx(env, null),
  ),
]);

const markerPlaced = handler((d: TMapMarkerPlaced, env) => {
  const player = byIds(env, d.steamID, d.eosID) ?? byName(env, d.name);
  return [
    pending(
      'MARKER_PLACED',
      { marker_type: d.markerType },
      logTime(d.time, env.now),
      eventCtx(env, player),
    ),
  ];
});

function gameMode(layer: string): string | undefined {
  const parts = layer.split('_');
  return parts.length >= 3 ? parts[1] : undefined;
}

const newGame = handler((d: TNewGame, env) => {
  env.matches.newGame();
  env.rounds.reset();
  return [
    pending(
      'NEW_GAME',
      {
        layer: d.layerClassname,
        ...(d.mapClassname ? { map: d.mapClassname } : {}),
        ...(gameMode(d.layerClassname)
          ? { game_mode: gameMode(d.layerClassname) }
          : {}),
        teams: [],
      },
      logTime(d.time, env.now),
      eventCtx(env, null),
    ),
  ];
});

const roundEnded = handler((d: TRoundEnded, env) => {
  const outcome = env.rounds.outcome;
  return [
    pending(
      'ROUND_ENDED',
      outcome ? { winner_team: outcome.winner, tickets: outcome.tickets } : {},
      logTime(d.time, env.now),
      eventCtx(env, null),
    ),
  ];
});

const roundTickets = handler((d: TRoundTickets, env) => {
  const team = toNumber(d.team);
  const tickets = toNumber(d.tickets);
  if (team !== null && tickets !== null) {
    env.rounds.record(d.layer, team, d.action === 'won', tickets);
  }
  return [];
});

const matchResult = handler((d: TMatchResult, env) => {
  const team = toNumber(d.teamID);
  const tickets = toNumber(d.tickets);
  if (team === null || tickets === null) return [];
  env.rounds.record(d.layer, team, d.result === 'won', tickets);
  const outcome = env.rounds.outcome;
  if (!outcome || !env.rounds.claim()) return [];
  return [
    pending(
      'MATCH_RESULT',
      { layer: d.layer, winner_team: outcome.winner, tickets: outcome.tickets },
      logTime(d.time, env.now),
      eventCtx(env, null),
    ),
  ];
});

const tickRate = handler((d: TTickRate, env) => [
  pending(
    'TICK_RATE',
    { tick_rate: d.tickRate },
    logTime(d.time, env.now),
    eventCtx(env, null),
  ),
]);

const adminBroadcast = handler((d: TAdminBroadcast, env) => [
  pending(
    'ADMIN_BROADCAST',
    { message: d.message },
    logTime(d.time, env.now),
    eventCtx(env, null),
  ),
]);

const adminAction = handler((d: TAdminAction, env) => {
  const target =
    byIds(env, d.steamID, d.eosID) ?? (d.name ? byName(env, d.name) : null);
  return [
    pending(
      'ADMIN_ACTION',
      {
        action: d.action,
        ...(target ? { target: playerRef(target) } : {}),
        details: d.message ?? d.reason ?? '',
      },
      logTime(d.time, env.now),
      eventCtx(env, target),
    ),
  ];
});

const eacAction = handler((d: TEacAction, env) => [
  pending(
    'EAC_ACTION',
    { action: d.action, ...(d.actionReason ? { reason: d.actionReason } : {}) },
    logTime(d.time, env.now),
    eventCtx(env, null),
  ),
]);

const CHAT_CHANNELS: Readonly<Record<string, ChatChannel>> = {
  ChatAll: 'all',
  ChatTeam: 'team',
  ChatSquad: 'squad',
  ChatAdmin: 'admin',
};

const chatMessage = handler((d: TChatMessage, env) => {
  const player = byIds(env, d.steamID, d.eosID);
  return [
    pending(
      'CHAT_MESSAGE',
      {
        channel: CHAT_CHANNELS[d.chat] ?? 'all',
        name: d.name,
        message: d.message,
      },
      logTime(d.time, env.now),
      eventCtx(env, player),
    ),
  ];
});

const warned = handler((d: TPlayerWarned, env) => [
  pending(
    'PLAYER_WARNED',
    { message: d.reason },
    logTime(d.time, env.now),
    eventCtx(env, byName(env, d.name)),
  ),
]);

const kicked = handler((d: TPlayerKicked, env) => [
  pending(
    'PLAYER_KICKED',
    { reason: '' },
    logTime(d.time, env.now),
    eventCtx(env, byIds(env, d.steamID, d.eosID) ?? byName(env, d.name)),
  ),
]);

/** Ban length in minutes from `1d`-style intervals; permanent or unknown give `undefined`. */
function banMinutes(interval: string): number | undefined {
  const parsed = /^(\d+)([mhdwM])$/.exec(interval.trim());
  if (!parsed) return undefined;
  const minutes = Number(parsed[1]) * MINUTES_PER_UNIT[parsed[2]];
  return minutes > 0 ? minutes : undefined;
}

const banned = handler((d: TPlayerBanned, env) => {
  const minutes = banMinutes(d.interval);
  return [
    pending(
      'PLAYER_BANNED',
      {
        reason: '',
        ...(minutes === undefined ? {} : { duration_minutes: minutes }),
      },
      logTime(d.time, env.now),
      eventCtx(env, byIds(env, d.steamID, null) ?? byName(env, d.name)),
    ),
  ];
});

function adminCamera(entered: boolean) {
  return handler((d: TPossessedAdminCamera | TUnPossessedAdminCamera, env) => [
    pending(
      'ADMIN_CAMERA',
      { entered },
      logTime(d.time, env.now),
      eventCtx(env, byIds(env, d.steamID, d.eosID)),
    ),
  ]);
}

type SquadCreatedLine = Pick<
  TSquadCreated,
  'name' | 'eosID' | 'steamID' | 'squadID' | 'squadName' | 'teamName'
> & { time?: string | Date };

const squadCreated = handler((d: SquadCreatedLine, env) => {
  const player = byIds(env, d.steamID, d.eosID);
  const teamName = /\d+/.exec(d.teamName)?.[0];
  return [
    pending(
      'SQUAD_CREATED',
      {
        team_id: player?.team_id ?? toNumber(teamName) ?? 0,
        squad_id: toNumber(d.squadID) ?? 0,
        name: d.squadName,
      },
      d.time ? logTime(d.time, env.now) : env.now,
      eventCtx(env, player),
    ),
  ];
});

const updatedAdmins = handler((admins: TAdmin, env) => {
  const entries: AdminEntry[] = [];
  for (const [id, groups] of Object.entries(admins)) {
    const player: PlayerRef | null = STEAM_ID.test(id)
      ? { steam_id: id, eos_id: null }
      : EOS_ID.test(id)
        ? { steam_id: null, eos_id: id }
        : null;
    if (!player) continue;
    for (const group of Object.keys(groups)) entries.push({ player, group });
  }
  return [
    pending(
      'UPDATED_ADMINS',
      { admins: entries },
      env.now,
      eventCtx(env, null),
    ),
  ];
});

const teamChanged = handler((d: TPlayerTeamChanged, env) => {
  const from = toNumber(d.oldTeamID);
  const to = toNumber(d.newTeamID);
  if (to === null) return [];
  return [
    pending(
      'PLAYER_TEAM_CHANGED',
      { ...(from === null ? {} : { from_team: from }), to_team: to },
      env.now,
      eventCtx(env, fromState(d.player)),
    ),
  ];
});

const squadChanged = handler((d: TPlayerSquadChanged, env) => {
  const from = toNumber(d.oldSquadID);
  const to = toNumber(d.newSquadID);
  const player = fromState(d.player);
  return [
    pending(
      'PLAYER_SQUAD_CHANGED',
      {
        team_id: player.team_id ?? 0,
        ...(from === null ? {} : { from_squad: from }),
        ...(to === null ? {} : { to_squad: to }),
      },
      env.now,
      eventCtx(env, player),
    ),
  ];
});

const roleChanged = handler((d: TPlayerRoleChanged, env) => [
  pending(
    'PLAYER_ROLE_CHANGED',
    { kit: d.newRole, is_squad_leader: d.isLeader },
    env.now,
    eventCtx(env, fromState(d.player)),
  ),
]);

/**
 * Source event name to mapper. Events that are not listed (listings, state
 * pushes, grenade and explosion lines, neutralised zones and so on) produce
 * nothing.
 */
const MAPPING = new Map<string, Handler>([
  [EVENTS.PLAYER_CONNECTED, connected],
  [EVENTS.PLAYER_DISCONNECTED, disconnected],
  [EVENTS.PLAYER_POSSESS, possess],
  [EVENTS.PLAYER_UNPOSSESS, unpossess],
  [EVENTS.VEHICLE_SEAT_CHANGE, seatChange],
  [EVENTS.PLAYER_RESPAWN, respawn],
  [EVENTS.PLAYER_DAMAGED, damaged],
  [EVENTS.PLAYER_WOUNDED, wounded],
  [EVENTS.PLAYER_DIED, died],
  [EVENTS.PLAYER_REVIVED, revived],
  [EVENTS.VEHICLE_DAMAGED, vehicleDamaged],
  [EVENTS.DEPLOYABLE_DAMAGED, deployableDamaged],
  [EVENTS.FOB_PLACED, fobPlaced],
  [EVENTS.RALLY_PLACED, rallyPlaced],
  [EVENTS.CAPTURE_ZONE_CAPTURED, flagCaptured],
  [EVENTS.MAP_MARKER_PLACED, markerPlaced],
  [EVENTS.NEW_GAME, newGame],
  [EVENTS.ROUND_ENDED, roundEnded],
  [EVENTS.ROUND_TICKETS, roundTickets],
  [EVENTS.MATCH_RESULT, matchResult],
  [EVENTS.TICK_RATE, tickRate],
  [EVENTS.ADMIN_BROADCAST, adminBroadcast],
  [EVENTS.ADMIN_ACTION, adminAction],
  [EVENTS.EAC_ACTION, eacAction],
  [EVENTS.CHAT_MESSAGE, chatMessage],
  [EVENTS.PLAYER_WARNED, warned],
  [EVENTS.PLAYER_KICKED, kicked],
  [EVENTS.PLAYER_BANNED, banned],
  [EVENTS.POSSESSED_ADMIN_CAMERA, adminCamera(true)],
  [EVENTS.UNPOSSESSED_ADMIN_CAMERA, adminCamera(false)],
  [EVENTS.SQUAD_CREATED, squadCreated],
  [EVENTS.UPDATED_ADMINS, updatedAdmins],
  [EVENTS.PLAYER_TEAM_CHANGED, teamChanged],
  [EVENTS.PLAYER_SQUAD_CHANGED, squadChanged],
  [EVENTS.PLAYER_ROLE_CHANGED, roleChanged],
]);

/** Source event names that {@link toPendingEvents} understands. */
export const MAPPED_SOURCE_EVENTS: readonly string[] = [...MAPPING.keys()];

/**
 * Turns a source event into journal events: `raw` is dropped, the IP moves
 * to `ip`, and `ctx` carries the match, the subject's ids, team and squad,
 * the participants and the catch-up flag. For combat events the subject is
 * the victim (the revived player for `PLAYER_REVIVED`); a nickname that
 * several players share resolves to nobody and gives `cause_kind = unknown`.
 * Unmapped events and lines that are covered by another event give `[]`.
 */
export function toPendingEvents(
  source: EnrichSource,
  env: EnrichEnv,
): PendingEvent[] {
  return MAPPING.get(source.event)?.(source.data, env) ?? [];
}
