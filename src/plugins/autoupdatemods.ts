import { z } from 'zod';
import { EVENTS } from '../constants';
import { adminBroadcast } from '../core';
import { definePlugin } from '../core/plugin';
import { getBridge } from './panel-bridge/api';
import type { MaintenancePlan } from './panel-bridge/protocol';

export default definePlugin({
  name: 'autoUpdateMods',
  description:
    'Выполняет плановые перезапуски панели: сообщает ей о готовности сервера сразу или после конца раунда.',
  optionsSchema: z.object({}),
  setup({ state, logger, registerDisposable }) {
    const { listener, execute } = state;
    const bridge = getBridge(state.serverId);
    if (!bridge) {
      logger.log(
        'Мост панели выключен: плановые перезапуски не обрабатываются.',
      );
      return;
    }

    const waiting = new Map<string, MaintenancePlan>();
    const announced = new Set<string>();

    const report = (planId: string): boolean => {
      if (bridge.maintenanceReady(planId)) return true;
      logger.warn(
        `Нет связи с панелью, готовность плана ${planId} не отправлена`,
      );
      return false;
    };

    const onRoundEnd = () => {
      for (const planId of [...waiting.keys()]) {
        if (report(planId)) waiting.delete(planId);
      }
    };

    const offPlan = bridge.onMaintenancePlan((plan) => {
      logger.log(
        `План обслуживания ${plan.plan_id}: ${plan.reasons.join(',')}, режим ${plan.mode}`,
      );
      if (plan.broadcast_message && !announced.has(plan.plan_id)) {
        announced.add(plan.plan_id);
        void adminBroadcast(execute, plan.broadcast_message).catch((error) =>
          logger.error(`Не удалось объявить план ${plan.plan_id}: ${error}`),
        );
      }
      if (plan.mode === 'now') {
        if (!report(plan.plan_id)) waiting.set(plan.plan_id, plan);
        return;
      }
      waiting.set(plan.plan_id, plan);
    });

    const offCancel = bridge.onMaintenanceCancel(({ plan_id }) => {
      waiting.delete(plan_id);
      announced.delete(plan_id);
    });

    listener.on(EVENTS.ROUND_ENDED, onRoundEnd);
    registerDisposable(() => {
      offPlan();
      offCancel();
      listener.off(EVENTS.ROUND_ENDED, onRoundEnd);
    });
  },
});
