import { describe, expect, it } from 'vitest';
import type { ExecuteReport } from '../../core/execute-hook';
import { ATTRIBUTION_WINDOW_MS, CommandsLog } from './commands-log';
import { channelEvent, type PendingEvent } from './journal';

const STEAM = '76561190000000001';
const EOS = '0123456789abcdef0123456789abcdef';

function setup() {
  let now = Date.parse('2026-03-01T12:00:00Z');
  const emitted: PendingEvent[] = [];
  const log = new CommandsLog({
    emit: (event) => emitted.push(event),
    now: () => new Date(now),
  });
  return {
    log,
    emitted,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function messageEvent(
  type: 'PLAYER_WARNED' | 'ADMIN_BROADCAST',
  message: string,
  ids: { steam?: string; eos?: string } = {},
): PendingEvent {
  const event = channelEvent(type, { message }, new Date());
  return {
    ...event,
    ctx: {
      ...event.ctx,
      steam_id: ids.steam ?? null,
      eos_id: ids.eos ?? null,
    },
  };
}

const plugin = (command: string, ok = true, error?: string): ExecuteReport => ({
  plugin: 'autoban',
  command,
  ok,
  ...(error === undefined ? {} : { error }),
});

describe('CommandsLog', () => {
  it('logs a plugin command as RCON_COMMAND_EXECUTED with the plugin as author', () => {
    const { log, emitted } = setup();

    log.reportPlugin(plugin('AdminEndMatch'));

    expect(emitted).toHaveLength(1);
    expect(emitted[0].event_type).toBe('RCON_COMMAND_EXECUTED');
    expect(emitted[0].data).toEqual({ command: 'AdminEndMatch', ok: true });
    expect(emitted[0].ctx.by).toBe('plugin:autoban');
  });

  it('keeps the error of a failed command', () => {
    const { log, emitted } = setup();

    log.reportPlugin(plugin('AdminKick 1 bye', false, 'timeout'));

    expect(emitted[0].data).toEqual({
      command: 'AdminKick 1 bye',
      ok: false,
      error: 'timeout',
    });
  });

  it('attributes a panel command to the initiator display name, not to a plugin', () => {
    const { log, emitted } = setup();

    log.reportPanel('AdminBroadcast hi', { ok: true }, 'Moderator');

    expect(emitted[0].ctx.by).toBe('panel:Moderator');
    expect(emitted[0].ctx.by?.startsWith('plugin:')).toBe(false);
  });

  it('sets the author of a warning that matches a warn command by steam id', () => {
    const { log } = setup();
    log.reportPlugin(plugin(`AdminWarn ${STEAM} Stop the spam`));

    const event = log.attribute(
      messageEvent('PLAYER_WARNED', 'Stop the spam', { steam: STEAM }),
    );

    expect(event.ctx.by).toBe('plugin:autoban');
  });

  it('matches a warning by EOS id', () => {
    const { log } = setup();
    log.reportPanel(`AdminWarn ${EOS} Rules`, { ok: true }, 'Moderator');

    const event = log.attribute(
      messageEvent('PLAYER_WARNED', 'Rules', { eos: EOS }),
    );

    expect(event.ctx.by).toBe('panel:Moderator');
  });

  it('does not match a warning addressed to someone else', () => {
    const { log } = setup();
    log.reportPlugin(plugin(`AdminWarn ${STEAM} Rules`));

    const event = log.attribute(
      messageEvent('PLAYER_WARNED', 'Rules', { steam: '76561190000000002' }),
    );

    expect(event.ctx.by).toBeNull();
  });

  it('does not match a warning with different text', () => {
    const { log } = setup();
    log.reportPlugin(plugin(`AdminWarn ${STEAM} Rules`));

    const event = log.attribute(
      messageEvent('PLAYER_WARNED', 'Rule', { steam: STEAM }),
    );

    expect(event.ctx.by).toBeNull();
  });

  it('matches an admin broadcast by its text alone', () => {
    const { log } = setup();
    log.reportPlugin(plugin('AdminBroadcast Server restarts soon'));

    const event = log.attribute(
      messageEvent('ADMIN_BROADCAST', 'Server restarts soon'),
    );

    expect(event.ctx.by).toBe('plugin:autoban');
  });

  it('does not match a broadcast with a warning command', () => {
    const { log } = setup();
    log.reportPlugin(plugin(`AdminWarn ${STEAM} Same text`));

    const event = log.attribute(messageEvent('ADMIN_BROADCAST', 'Same text'));

    expect(event.ctx.by).toBeNull();
  });

  it('matches a command once', () => {
    const { log } = setup();
    log.reportPlugin(plugin('AdminBroadcast once'));

    log.attribute(messageEvent('ADMIN_BROADCAST', 'once'));
    const second = log.attribute(messageEvent('ADMIN_BROADCAST', 'once'));

    expect(second.ctx.by).toBeNull();
  });

  it('still matches exactly at the end of the window', () => {
    const { log, advance } = setup();
    log.reportPlugin(plugin('AdminBroadcast edge'));
    advance(ATTRIBUTION_WINDOW_MS);

    const event = log.attribute(messageEvent('ADMIN_BROADCAST', 'edge'));

    expect(event.ctx.by).toBe('plugin:autoban');
  });

  it('does not match a command older than the window', () => {
    const { log, advance } = setup();
    log.reportPlugin(plugin('AdminBroadcast late'));
    advance(ATTRIBUTION_WINDOW_MS + 1);

    const event = log.attribute(messageEvent('ADMIN_BROADCAST', 'late'));

    expect(event.ctx.by).toBeNull();
  });

  it('does not remember a failed command', () => {
    const { log } = setup();
    log.reportPlugin(plugin('AdminBroadcast failed', false, 'refused'));

    const event = log.attribute(messageEvent('ADMIN_BROADCAST', 'failed'));

    expect(event.ctx.by).toBeNull();
  });

  it('leaves other events and their context unchanged', () => {
    const { log } = setup();
    log.reportPlugin(plugin('AdminBroadcast chat'));
    const chat = channelEvent(
      'ADMIN_BROADCAST',
      { message: 'chat' },
      new Date(),
    );
    const other = messageEvent('ADMIN_BROADCAST', 'unrelated');

    expect(log.attribute(other)).toBe(other);
    expect(log.attribute(chat).ctx.by).toBe('plugin:autoban');
  });
});
