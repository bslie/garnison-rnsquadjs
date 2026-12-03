import { z } from 'zod';
import { EVENTS } from '../constants';
import { definePlugin } from '../core/plugin';
import {
  createTimeStampForRestartServer,
  getTimeStampForRestartServer,
} from '../rnsdb';
import { getPlayers } from './helpers';
import { getBridge } from './panel-bridge/api';

const optionsSchema = z.object({
  emptyGraceMs: z.coerce.number().int().positive().default(300000),
  minUptimeMs: z.coerce.number().int().positive().default(86400000),
});

export default definePlugin({
  name: 'autorestartServers',
  description: 'Авторестарт пустого сервера раз в сутки.',
  optionsSchema,
  setup({ state, options, logger, registerDisposable }) {
    const { listener, id } = state;
    const { emptyGraceMs, minUptimeMs } = options;
    let restartTimeout: NodeJS.Timeout | null = null;

    const clearRestartTimeout = () => {
      if (restartTimeout) {
        clearTimeout(restartTimeout);
        restartTimeout = null;
      }
    };

    const setRestartTimeout = () => {
      restartTimeout = setTimeout(async () => {
        restartTimeout = null;
        try {
          const bridge = getBridge(state.serverId);
          if (!bridge?.isConnected()) {
            logger.warn('Нет связи с панелью: рестарт отложен');
            return;
          }
          logger.log('Запрос рестарта сервера у панели...');
          await createTimeStampForRestartServer(id);
          if (!bridge.restartRequest('daily')) {
            logger.warn(
              'Запрос рестарта не отправлен: связь с панелью потеряна',
            );
          }
        } catch (e) {
          logger.error(`autorestartServers: ошибка рестарта: ${String(e)}`);
        }
      }, emptyGraceMs);
    };

    const autorestart = async () => {
      const lastRestartTime = await getTimeStampForRestartServer(id);
      if (!lastRestartTime) return;
      if (Date.now() - lastRestartTime <= minUptimeMs) return;

      const players = getPlayers(state);
      if (Array.isArray(players) && players.length === 0) {
        if (!restartTimeout) {
          logger.log('Сервер пуст. Планируется рестарт');
          setRestartTimeout();
        }
      } else {
        clearRestartTimeout();
      }
    };

    listener.on(EVENTS.UPDATED_PLAYERS, autorestart);
    registerDisposable(() => listener.off(EVENTS.UPDATED_PLAYERS, autorestart));
    registerDisposable(clearRestartTimeout);
  },
});
