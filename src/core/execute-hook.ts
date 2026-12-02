import type { TExecute, TState } from '../types';

/** Outcome of an RCON command sent by a plugin. */
export type ExecuteReport = {
  plugin: string;
  command: string;
  ok: boolean;
  error?: string;
};

export type ExecuteSink = (report: ExecuteReport) => void;

/** Read-only polls that the core issues on a timer; they are not reported. */
const POLL_COMMAND = /^(List|Show)/;

/**
 * Returns a view of `state` for one plugin. Its `execute` and `rcon.execute`
 * pass commands through to the server and report every mutating command to
 * `sink`. Other fields are read and written on the original state, so the
 * view is always live.
 */
export const wrapStateForPlugin = (
  state: TState,
  pluginName: string,
  sink: ExecuteSink,
): TState => {
  const execute: TExecute = (command) => {
    const reported = !POLL_COMMAND.test(command);
    return state.execute(command).then(
      (response) => {
        if (reported) sink({ plugin: pluginName, command, ok: true });
        return response;
      },
      (error: unknown) => {
        if (reported) {
          sink({
            plugin: pluginName,
            command,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      },
    );
  };

  const rcon = new Proxy(state.rcon, {
    get: (target, prop, receiver) =>
      prop === 'execute' ? execute : Reflect.get(target, prop, receiver),
  });

  return new Proxy(state, {
    get: (target, prop, receiver) => {
      if (prop === 'execute') return execute;
      if (prop === 'rcon') return rcon;
      return Reflect.get(target, prop, receiver);
    },
  });
};
