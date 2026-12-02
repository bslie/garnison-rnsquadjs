import type { ExecuteReport } from '../../core/execute-hook';
import { channelEvent, type PendingEvent } from './journal';
import type { RconCommandExecutedData } from './protocol';

/**
 * How long a warning or broadcast command waits for the game event it
 * produces. The game reports the result within a second, so the window is
 * generous while keeping stale commands from claiming unrelated events.
 */
export const ATTRIBUTION_WINDOW_MS = 5000;

export type CommandOutcome = { ok: boolean; error?: string };

export type CommandsLogOptions = {
  /** Receives every event this log creates, in order. */
  emit: (event: PendingEvent) => void;
  now?: () => Date;
};

type Remembered = {
  by: string;
  kind: 'warn' | 'broadcast';
  /** SteamID64 or EOS ID the warning was addressed to. */
  target: string | null;
  text: string;
  at: number;
};

const WARN = /^AdminWarn (\S+) (.+)$/;
const BROADCAST = /^AdminBroadcast (.+)$/;

/**
 * Records RCON commands as `RCON_COMMAND_EXECUTED` and attributes the
 * `PLAYER_WARNED` and `ADMIN_BROADCAST` events they cause to their author.
 *
 * Only successful warnings and broadcasts are remembered. Each remembered
 * command matches at most one event and expires after
 * {@link ATTRIBUTION_WINDOW_MS}; the match compares the exact text, and a
 * warning also compares its target.
 */
export class CommandsLog {
  private pending: Remembered[] = [];
  private readonly now: () => Date;

  constructor(private readonly options: CommandsLogOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /** Logs a mutating command that a plugin sent. */
  reportPlugin(report: ExecuteReport): void {
    this.record(
      report.command,
      { ok: report.ok, error: report.error },
      `plugin:${report.plugin}`,
    );
  }

  /** Logs a command the panel sent, attributed to its initiator's display name. */
  reportPanel(command: string, outcome: CommandOutcome, display: string): void {
    this.record(command, outcome, `panel:${display}`);
  }

  /**
   * Sets `ctx.by` of a `PLAYER_WARNED` or `ADMIN_BROADCAST` event to the
   * author of the command that matches it. Other events, and events without
   * a match, are returned unchanged.
   */
  attribute(event: PendingEvent): PendingEvent {
    if (
      event.event_type !== 'PLAYER_WARNED' &&
      event.event_type !== 'ADMIN_BROADCAST'
    ) {
      return event;
    }
    const at = this.now().getTime();
    this.pending = this.pending.filter(
      (p) => at - p.at <= ATTRIBUTION_WINDOW_MS,
    );

    const message = event.data.message;
    const index = this.pending.findIndex((p) => {
      if (p.text !== message) return false;
      if (event.event_type === 'ADMIN_BROADCAST') return p.kind === 'broadcast';
      return (
        p.kind === 'warn' &&
        p.target !== null &&
        (p.target === event.ctx.steam_id || p.target === event.ctx.eos_id)
      );
    });
    if (index === -1) return event;

    const [match] = this.pending.splice(index, 1);
    return { ...event, ctx: { ...event.ctx, by: match.by } };
  }

  private record(command: string, outcome: CommandOutcome, by: string): void {
    const at = this.now();
    const data: RconCommandExecutedData = { command, ok: outcome.ok };
    if (outcome.error !== undefined) data.error = outcome.error;

    const event = channelEvent('RCON_COMMAND_EXECUTED', data, at);
    this.options.emit({ ...event, ctx: { ...event.ctx, by } });

    if (outcome.ok) this.remember(command, by, at.getTime());
  }

  private remember(command: string, by: string, at: number): void {
    const warn = WARN.exec(command);
    if (warn) {
      this.pending.push({
        by,
        kind: 'warn',
        target: warn[1],
        text: warn[2],
        at,
      });
      return;
    }
    const broadcast = BROADCAST.exec(command);
    if (broadcast) {
      this.pending.push({
        by,
        kind: 'broadcast',
        target: null,
        text: broadcast[1],
        at,
      });
    }
  }
}
