import type { EventEmitter } from 'node:events';
import { EVENTS } from '../../constants';
import { parsePlayers } from '../../core/squad-rcon';
import type { Logger } from '../../logger';
import type { TExecute, TPlayer } from '../../types';
import type { BridgeClient } from './client';
import type { BanEntry } from './protocol';

/** Ids of a player as the game reports them. */
export type PlayerIds = { eosID?: string | null; steamID?: string | null };

const FALLBACK_MESSAGE = 'You are banned from this server';

/** The bans the panel sent, by `ban_id`. */
export class BanCache {
  private readonly entries = new Map<number, BanEntry>();

  /** Replaces the whole list, as after every `hello_ok`. */
  replace(bans: BanEntry[]): void {
    this.entries.clear();
    for (const ban of bans) this.entries.set(ban.ban_id, ban);
  }

  upsert(ban: BanEntry): void {
    this.entries.set(ban.ban_id, ban);
  }

  remove(banId: number): void {
    this.entries.delete(banId);
  }

  get size(): number {
    return this.entries.size;
  }

  /**
   * The ban that covers a player at `now` (epoch ms), matching either id.
   * Expired bans and bans with an unreadable expiry never match.
   */
  find(player: PlayerIds, now: number): BanEntry | undefined {
    for (const ban of this.entries.values()) {
      if (covers(ban, player, now)) return ban;
    }
    return undefined;
  }
}

/** Whether `ban` is in force at `now` and names either id of `player`. */
function covers(ban: BanEntry, player: PlayerIds, now: number): boolean {
  if (ban.expires_at !== null) {
    const expiresAt = Date.parse(ban.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;
  }
  const eos = player.eosID?.toLowerCase();
  if (eos && ban.eos_id?.toLowerCase() === eos) return true;
  return Boolean(player.steamID) && ban.steam_id === player.steamID;
}

/** `AdminKick` takes the rest of the line as the reason, so it must be one line. */
function kickReason(ban: BanEntry): string {
  const message = ban.kick_message.replace(/[\r\n\0]+/g, ' ').trim();
  return message || FALLBACK_MESSAGE;
}

/** The EOS ID when present, otherwise the SteamID64. */
function kickId(player: PlayerIds): string | null {
  return player.eosID || player.steamID || null;
}

/** Dependencies of {@link attachBans}. */
export type BansDeps = {
  execute: TExecute;
  /** Players of the server; `undefined` before the first state update. */
  players: () => TPlayer[] | undefined;
  logger: Logger;
  now?: () => number;
};

/** What {@link attachBans} hands back. */
export type BansHandle = {
  cache: BanCache;
  /**
   * One `ListPlayers` pass that kicks every banned player. Run it once the
   * log catch-up is over: connects read while catching up are not given to
   * the plugin emitter, so a player who joined during downtime is only found
   * here.
   */
  checkOnline(): Promise<void>;
  /** Removes every listener. */
  dispose(): void;
};

/**
 * Enforces the panel's bans: the cache follows `ban_list` and `ban_change`,
 * an added ban kicks matching online players at once, and a live
 * `PLAYER_CONNECTED` of a banned player is kicked. Bans are never written
 * with `AdminBan`.
 */
export function attachBans(
  client: Pick<BridgeClient, 'on'>,
  emitter: EventEmitter,
  deps: BansDeps,
): BansHandle {
  const { execute, logger } = deps;
  const now = deps.now ?? Date.now;
  const cache = new BanCache();

  const kick = async (player: PlayerIds, ban: BanEntry): Promise<void> => {
    const id = kickId(player);
    if (!id) return;
    try {
      await execute(`AdminKick ${id} ${kickReason(ban)}`);
      logger.log(`Kicked banned player ${id} (ban ${ban.ban_id})`);
    } catch (error) {
      logger.error(`Could not kick banned player ${id}: ${String(error)}`);
    }
  };

  const kickMatching = async (
    players: PlayerIds[],
    find: (player: PlayerIds) => BanEntry | undefined,
  ): Promise<void> => {
    for (const player of players) {
      const ban = find(player);
      if (ban) await kick(player, ban);
    }
  };

  const offList = client.on('ban_list', (frame) => cache.replace(frame.bans));
  const offChange = client.on('ban_change', (frame) => {
    if (frame.op === 'remove') {
      cache.remove(frame.ban_id);
      return;
    }
    cache.upsert(frame.ban);
    const { ban } = frame;
    void kickMatching(deps.players() ?? [], (player) =>
      covers(ban, player, now()) ? ban : undefined,
    );
  });

  const onConnected = (player: PlayerIds): void => {
    const ban = cache.find(player, now());
    if (ban) void kick(player, ban);
  };
  emitter.on(EVENTS.PLAYER_CONNECTED, onConnected);

  return {
    cache,
    async checkOnline() {
      if (cache.size === 0) return;
      try {
        await kickMatching(
          parsePlayers(await execute('ListPlayers')),
          (player) => cache.find(player, now()),
        );
      } catch (error) {
        logger.error(`Ban check of online players failed: ${String(error)}`);
      }
    },
    dispose() {
      offList();
      offChange();
      emitter.off(EVENTS.PLAYER_CONNECTED, onConnected);
    },
  };
}
