import EventEmitter from 'events';
import { LogsReaderEvents } from 'squad-logs';
import { RconEvents } from 'squad-rcon';
import { TEvents } from '../../types';
import { chatCommandParser, convertObjToArrayEvents } from './helpers';

export type ListenerErrorHandler = (
  event: string | symbol,
  error: unknown,
) => void;

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as PromiseLike<unknown> | null)?.then === 'function';

/**
 * Calls every listener even if an earlier one throws or rejects; failures go
 * to `onListenerError` instead of the caller of `emit` or the process.
 */
export class IsolatingEmitter extends EventEmitter {
  constructor(private readonly onListenerError: ListenerErrorHandler) {
    super();
  }

  emit(event: string | symbol, ...args: unknown[]): boolean {
    if (event === 'error' && this.listenerCount('error') === 0) {
      return super.emit(event, ...args);
    }

    // rawListeners keeps the once() wrappers, which remove themselves when
    // called, so once semantics hold even if the listener throws.
    const listeners = this.rawListeners(event) as ((
      ...listenerArgs: unknown[]
    ) => unknown)[];

    for (const listener of listeners) {
      try {
        const result = listener.apply(this, args);
        if (isThenable(result)) {
          Promise.resolve(result).catch((error: unknown) =>
            this.onListenerError(event, error),
          );
        }
      } catch (error) {
        this.onListenerError(event, error);
      }
    }

    return listeners.length > 0;
  }
}

export const initEvents = ({
  rconEmitter,
  logsEmitter,
  onListenerError,
}: TEvents & { onListenerError: ListenerErrorHandler }) => {
  const coreEmitter = new IsolatingEmitter(onListenerError);
  const localEmitter = new IsolatingEmitter(onListenerError);

  coreEmitter.setMaxListeners(50);
  localEmitter.setMaxListeners(50);

  const rconEvents = convertObjToArrayEvents(RconEvents);
  const logsEvents = convertObjToArrayEvents(LogsReaderEvents);

  rconEvents.forEach((event) => {
    if (event !== RconEvents.SQUAD_CREATED) {
      rconEmitter.on(event, (data) => coreEmitter.emit(event, data));
    }
  });

  logsEvents.forEach((event) => {
    logsEmitter.on(event, (data) => coreEmitter.emit(event, data));
  });

  chatCommandParser(coreEmitter);

  return { coreEmitter, localEmitter };
};
