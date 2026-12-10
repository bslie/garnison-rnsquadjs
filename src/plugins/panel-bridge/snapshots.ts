import type { EventEmitter } from 'events';
import type { TServerInfo } from 'squad-rcon';
import {
  EVENTS,
  UPDATE_TIMEOUT,
  UPDATERS_REJECT_TIMEOUT,
} from '../../constants';
import type { TAdmin, TPlayer, TSquad } from '../../types';
import {
  eventCtx,
  fromState,
  pending,
  toPendingEvents,
  type EnrichEnv,
  type EnrichSource,
} from './enrich';
import type { PendingEvent } from './journal';
import type {
  ServerInfoData,
  SnapshotPlayer,
  SnapshotTeamsData,
  SquadUpdatedData,
} from './protocol';

const KEYFRAME_INTERVAL = 15 * 60 * 1000;

/** Options of {@link createSnapshots}. */
export type SnapshotOptions = {
  /** The core emitter: its own state polls and lifecycle events arrive here. */
  coreListener: EventEmitter;
  /** RCON `execute` without the plugin hook. */
  execute: (command: string) => Promise<string>;
  /** Enrichment environment, read on every emit. */
  env: () => EnrichEnv;
  /** Receives the events produced by one step, in order. */
  emit: (events: PendingEvent[]) => void;
  /**
   * What the core read before the bridge started. It is the baseline of the
   * first changes and of the first keyframe, which also carries `admins`.
   */
  initial?: {
    players?: TPlayer[];
    squads?: TSquad[];
    serverInfo?: TServerInfo;
    admins?: TAdmin;
  };
};

/** Handle returned by {@link createSnapshots}. */
export type Snapshots = {
  /** Emits a keyframe of the state known now. */
  keyframe(): void;
  /** Reads the server info now; `null` when the server does not answer. */
  readServerInfo(): Promise<TServerInfo | null>;
  /** Removes the listeners and timers. */
  stop(): void;
};

function serverInfoData(info: TServerInfo): ServerInfoData {
  return {
    name: info.serverName,
    layer: info.currentLayer,
    ...(info.nextLayer ? { next_layer: info.nextLayer } : {}),
    players: info.playerCount,
    max_players: info.maxPlayers,
    public_queue: info.publicQueue,
    reserved_queue: info.reserveQueue,
    play_time_s: info.matchStartTime,
  };
}

function teamsData(info: TServerInfo): SnapshotTeamsData {
  return {
    teams: [
      { team_id: 1, faction: info.teamOne },
      { team_id: 2, faction: info.teamTwo },
    ],
  };
}

/**
 * Play time grows between every two polls, so it is left out when two
 * server infos are compared.
 */
function serverInfoKey(data: ServerInfoData): string {
  return JSON.stringify({ ...data, play_time_s: 0 });
}

function playerKey(player: TPlayer): string {
  return player.steamID || player.eosID;
}

function squadKey(squad: TSquad): string {
  return `${squad.teamID}:${squad.squadID}`;
}

function squadData(squad: TSquad): SquadUpdatedData | null {
  const teamId = Number(squad.teamID);
  const squadId = Number(squad.squadID);
  if (
    squad.teamID === null ||
    !Number.isInteger(teamId) ||
    !Number.isInteger(squadId)
  ) {
    return null;
  }
  return {
    team_id: teamId,
    squad_id: squadId,
    name: squad.squadName,
    size: Number(squad.size),
    locked: squad.locked === 'True',
  };
}

function snapshotPlayer(player: TPlayer): SnapshotPlayer {
  const info = fromState(player);
  return {
    player: { steam_id: info.steam_id, eos_id: info.eos_id },
    name: info.name ?? '',
    ...(info.team_id === null ? {} : { team_id: info.team_id }),
    ...(info.squad_id === null ? {} : { squad_id: info.squad_id }),
    ...(info.kit ? { kit: info.kit } : {}),
    is_squad_leader: player.isLeader,
  };
}

/**
 * Keeps the last known players, squads, server info and admins, and turns
 * their changes into events. The first player and squad observations form
 * the baseline for the keyframe.
 *
 * Players and squads come from the core's 30 s polls (`UPDATED_PLAYERS`,
 * `UPDATED_SQUADS`). Server info is polled here, since the core reads it only
 * on `NEW_GAME`. On `NEW_GAME` all three are read again and a keyframe follows.
 */
export function createSnapshots(options: SnapshotOptions): Snapshots {
  const { coreListener, execute, env, emit, initial } = options;
  let players: Map<string, TPlayer> | null = initial?.players
    ? new Map(initial.players.map((player) => [playerKey(player), player]))
    : null;
  let squads: Map<string, TSquad> | null = initial?.squads
    ? new Map(initial.squads.map((squad) => [squadKey(squad), squad]))
    : null;
  let serverInfo: TServerInfo | null = initial?.serverInfo ?? null;
  let adminsKey: string | null = null;
  let startAdmins: TAdmin | null = initial?.admins ?? null;

  const flush = (events: PendingEvent[]) => {
    if (events.length > 0) emit(events);
  };

  /** Sends one RCON command; resolves with the parsed reply, or `null` on timeout. */
  const query = <T>(command: string): Promise<T | null> =>
    new Promise((resolve) => {
      const onReply = (data: T) => {
        clearTimeout(timer);
        resolve(data);
      };
      const timer = setTimeout(() => {
        coreListener.off(command, onReply);
        resolve(null);
      }, UPDATERS_REJECT_TIMEOUT);
      coreListener.once(command, onReply);
      execute(command).catch(() => {
        clearTimeout(timer);
        coreListener.off(command, onReply);
        resolve(null);
      });
    });

  const onPlayers = (list: TPlayer[]) => {
    const next = new Map(list.map((player) => [playerKey(player), player]));
    const e = env();
    const sources: EnrichSource[] = [];
    if (players) {
      for (const [key, player] of next) {
        const before = players.get(key);
        if (!before) continue;
        if (before.teamID !== player.teamID) {
          sources.push({
            event: EVENTS.PLAYER_TEAM_CHANGED,
            data: {
              player,
              oldTeamID: before.teamID,
              newTeamID: player.teamID,
            },
          });
        }
        if ((before.squadID ?? null) !== (player.squadID ?? null)) {
          sources.push({
            event: EVENTS.PLAYER_SQUAD_CHANGED,
            data: {
              player,
              oldSquadID: before.squadID,
              newSquadID: player.squadID,
            },
          });
        }
        if (
          before.role !== player.role ||
          before.isLeader !== player.isLeader
        ) {
          sources.push({
            event: EVENTS.PLAYER_ROLE_CHANGED,
            data: {
              player,
              oldRole: before.role,
              newRole: player.role,
              isLeader: player.isLeader,
            },
          });
        }
      }
    }
    players = next;
    e.roster.replace(list);
    flush(sources.flatMap((source) => toPendingEvents(source, e)));
  };

  const onSquads = (list: TSquad[]) => {
    const next = new Map(list.map((squad) => [squadKey(squad), squad]));
    const e = env();
    const events: PendingEvent[] = [];
    if (squads) {
      for (const [key, squad] of next) {
        const data = squadData(squad);
        if (!data) continue;
        const before = squads.get(key);
        if (
          !before ||
          JSON.stringify(squadData(before)) !== JSON.stringify(data)
        ) {
          events.push(
            pending(
              'SQUAD_UPDATED',
              data,
              e.now,
              eventCtx(e, null, {
                team_id: data.team_id,
                squad_id: data.squad_id,
              }),
            ),
          );
        }
      }
      for (const [key, before] of squads) {
        const data = squadData(before);
        if (next.has(key) || !data) continue;
        events.push(
          pending(
            'SQUAD_DISBANDED',
            { team_id: data.team_id, squad_id: data.squad_id },
            e.now,
            eventCtx(e, null, {
              team_id: data.team_id,
              squad_id: data.squad_id,
            }),
          ),
        );
      }
    }
    squads = next;
    flush(events);
  };

  const onServerInfo = (info: TServerInfo) => {
    const previous = serverInfo;
    serverInfo = info;
    const data = serverInfoData(info);
    const e = env();
    const ctx = eventCtx(e, null);
    const events: PendingEvent[] = [];
    if (
      !previous ||
      serverInfoKey(serverInfoData(previous)) !== serverInfoKey(data)
    ) {
      events.push(pending('SERVER_INFO_UPDATED', data, e.now, ctx));
    }
    if (
      !previous ||
      previous.currentLayer !== info.currentLayer ||
      previous.teamOne !== info.teamOne ||
      previous.teamTwo !== info.teamTwo
    ) {
      events.push(pending('SNAPSHOT_TEAMS', teamsData(info), e.now, ctx));
    }
    flush(events);
  };

  const onAdmins = (admins: TAdmin) => {
    const key = JSON.stringify(admins);
    if (key === adminsKey) return;
    adminsKey = key;
    flush(
      toPendingEvents({ event: EVENTS.UPDATED_ADMINS, data: admins }, env()),
    );
  };

  const pollServerInfo = async () => {
    const info = await query<TServerInfo>(EVENTS.SHOW_SERVER_INFO);
    if (info) onServerInfo(info);
    return info;
  };

  const refreshAll = async () => {
    const [list, squadList, info] = await Promise.all([
      query<TPlayer[]>(EVENTS.LIST_PLAYERS),
      query<TSquad[]>(EVENTS.LIST_SQUADS),
      query<TServerInfo>(EVENTS.SHOW_SERVER_INFO),
    ]);
    if (list) onPlayers(list);
    if (squadList) onSquads(squadList);
    // The following keyframe carries both the server info and the teams.
    // A timeout during the transition must not publish the previous map's info.
    serverInfo = info;
  };

  const keyframe = () => {
    const e = env();
    const events: PendingEvent[] = [];
    if (startAdmins && adminsKey === null) {
      adminsKey = JSON.stringify(startAdmins);
      events.push(
        ...toPendingEvents(
          { event: EVENTS.UPDATED_ADMINS, data: startAdmins },
          e,
        ),
      );
    }
    startAdmins = null;
    if (players) {
      events.push(
        pending(
          'SNAPSHOT_PLAYERS',
          { players: [...players.values()].map(snapshotPlayer) },
          e.now,
          eventCtx(e, null),
        ),
      );
    }
    if (squads) {
      const data = [...squads.values()].flatMap((squad) => {
        const entry = squadData(squad);
        return entry ? [entry] : [];
      });
      events.push(
        pending('SNAPSHOT_SQUADS', { squads: data }, e.now, eventCtx(e, null)),
      );
    }
    if (serverInfo) {
      events.push(
        pending(
          'SNAPSHOT_TEAMS',
          teamsData(serverInfo),
          e.now,
          eventCtx(e, null),
        ),
        pending(
          'SNAPSHOT_SERVER_INFO',
          serverInfoData(serverInfo),
          e.now,
          eventCtx(e, null),
        ),
      );
    }
    flush(events);
  };

  const listen = <A extends unknown[]>(
    event: string,
    handler: (...args: A) => void,
  ) => {
    coreListener.on(event, handler);
    return () => {
      coreListener.off(event, handler);
    };
  };
  const unsubscribes = [
    listen(EVENTS.UPDATED_PLAYERS, onPlayers),
    listen(EVENTS.UPDATED_SQUADS, onSquads),
    listen(EVENTS.UPDATED_ADMINS, onAdmins),
    listen(EVENTS.PLAYER_CONNECTED, () => void pollServerInfo()),
    listen(EVENTS.SQUAD_CREATED, () => void pollServerInfo()),
    listen(EVENTS.NEW_GAME, () => void refreshAll().then(keyframe)),
  ];

  const infoTimer = setInterval(() => void pollServerInfo(), UPDATE_TIMEOUT);
  const keyframeTimer = setInterval(() => {
    if (players && players.size > 0) keyframe();
  }, KEYFRAME_INTERVAL);

  return {
    keyframe,
    readServerInfo: pollServerInfo,
    stop() {
      for (const unsubscribe of unsubscribes) unsubscribe();
      clearInterval(infoTimer);
      clearInterval(keyframeTimer);
    },
  };
}
