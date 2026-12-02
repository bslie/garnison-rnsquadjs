import EventEmitter from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVENTS } from '../../constants';
import { initEvents, IsolatingEmitter } from './events';

const flush = () => new Promise((resolve) => setImmediate(resolve));

const initServer = () => {
  const rconEmitter = new EventEmitter();
  const logsEmitter = new EventEmitter();
  const onListenerError = vi.fn();
  const events = initEvents({ rconEmitter, logsEmitter, onListenerError });
  return { rconEmitter, logsEmitter, onListenerError, ...events };
};

describe('listener isolation', () => {
  const uncaught = vi.fn();
  const unhandled = vi.fn();

  beforeEach(() => {
    process.on('uncaughtException', uncaught);
    process.on('unhandledRejection', unhandled);
  });

  afterEach(() => {
    process.off('uncaughtException', uncaught);
    process.off('unhandledRejection', unhandled);
  });

  it('keeps one server failing listeners away from its other listeners and other servers', async () => {
    const server1 = initServer();
    const server2 = initServer();
    const thrown = new Error('sync failure');
    const rejected = new Error('async failure');
    const received1 = vi.fn();
    const received2 = vi.fn();

    server1.coreEmitter.on(EVENTS.NEW_GAME, () => {
      throw thrown;
    });
    server1.coreEmitter.on(EVENTS.NEW_GAME, async () => {
      throw rejected;
    });
    server1.coreEmitter.on(EVENTS.NEW_GAME, received1);
    server2.coreEmitter.on(EVENTS.NEW_GAME, received2);

    const payload = { layer: 'Narva_AAS_v1' };
    expect(() =>
      server1.logsEmitter.emit(EVENTS.NEW_GAME, payload),
    ).not.toThrow();
    server2.logsEmitter.emit(EVENTS.NEW_GAME, payload);
    await flush();

    expect(received1).toHaveBeenCalledWith(payload);
    expect(received2).toHaveBeenCalledWith(payload);
    expect(server1.onListenerError).toHaveBeenCalledTimes(2);
    expect(server1.onListenerError).toHaveBeenCalledWith(
      EVENTS.NEW_GAME,
      thrown,
    );
    expect(server1.onListenerError).toHaveBeenCalledWith(
      EVENTS.NEW_GAME,
      rejected,
    );
    expect(server2.onListenerError).not.toHaveBeenCalled();
    expect(uncaught).not.toHaveBeenCalled();
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('isolates listeners of the plugin-facing emitter too', async () => {
    const server = initServer();
    const received = vi.fn();

    server.localEmitter.on('CUSTOM', () => {
      throw new Error('plugin failure');
    });
    server.localEmitter.on('CUSTOM', received);

    expect(server.localEmitter.emit('CUSTOM', 1)).toBe(true);
    await flush();

    expect(received).toHaveBeenCalledWith(1);
    expect(server.onListenerError).toHaveBeenCalledOnce();
    expect(uncaught).not.toHaveBeenCalled();
  });

  it('removes once listeners even when they throw or reject', async () => {
    const onListenerError = vi.fn();
    const emitter = new IsolatingEmitter(onListenerError);
    const throwing = vi.fn(() => {
      throw new Error('once');
    });
    const rejecting = vi.fn(async () => {
      throw new Error('once async');
    });

    emitter.once('event', throwing);
    emitter.once('event', rejecting);
    emitter.emit('event');
    emitter.emit('event');
    await flush();

    expect(throwing).toHaveBeenCalledOnce();
    expect(rejecting).toHaveBeenCalledOnce();
    expect(emitter.listenerCount('event')).toBe(0);
    expect(onListenerError).toHaveBeenCalledTimes(2);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('keeps the usual emit contract', () => {
    const emitter = new IsolatingEmitter(vi.fn());
    const listener = vi.fn();
    emitter.on('event', listener);

    expect(emitter.emit('event', 'a', 'b')).toBe(true);
    expect(emitter.emit('nobody')).toBe(false);
    expect(listener).toHaveBeenCalledWith('a', 'b');
    expect(() => emitter.emit('error', new Error('unhandled'))).toThrow(
      'unhandled',
    );
  });
});
