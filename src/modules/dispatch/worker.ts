import type { Ctx } from '../../platform/context.ts';
import type { Events } from '../../platform/events.ts';
import { metrics } from '../../platform/metrics.ts';
import type { Orders } from '../orders/service.ts';
import type { Dispatch } from './service.ts';

const IDLE_MS = 250;

export function createWorker(
  { config, log }: Pick<Ctx, 'config' | 'log'>,
  dispatch: Dispatch,
  orders: Orders,
  events: Events,
) {
  let running = false;
  let tasks: Promise<void>[] = [];
  const sleepers = new Set<() => void>();
  const maintenance = new Set<() => void>();

  /** Sleeps, unless something in this process says there is work. */
  const idle = (ms: number, group = sleepers) =>
    new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        group.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      group.add(wake);
    });
  const wakeOne = () => sleepers.values().next().value?.();

  // One poller is enough on an empty queue. A burst of READY notifications
  // wakes one more worker per order, up to the configured concurrency.
  async function dispatchLoop(index: number) {
    while (running) {
      try {
        if ((await dispatch.step()) === 'idle' && running) await idle(index === 0 ? IDLE_MS : 2000);
      } catch (err) {
        log.error({ err }, 'dispatch step failed');
        await idle(500);
      }
    }
  }

  async function housekeeping() {
    for (let second = 0; running; second++) {
      try {
        await dispatch.updateSurge();
        if (second % 5 === 0) await dispatch.releaseSilentRiders();
        if (second % 60 === 0) {
          await orders.expireUnpaid(config.UNPAID_EXPIRES_MINUTES);
          const unanswered = await orders.expireUnanswered(config.UNANSWERED_EXPIRES_MINUTES);
          if (unanswered) {
            metrics.unanswered.inc(unanswered);
            log.warn({ orders: unanswered }, 'restaurants did not answer paid orders, refunds are due');
          }
          metrics.kitchenOverdue.set(await orders.overdueInKitchen());
        }
        if (second % 3600 === 0) await orders.forgetOldKeys();
      } catch (err) {
        log.error({ err }, 'dispatch housekeeping failed');
      }
      const until = Date.now() + 1_000;
      while (running && Date.now() < until) await idle(until - Date.now(), maintenance);
    }
  }

  return {
    start() {
      running = true;
      events.local.on('dispatch', wakeOne);
      tasks = [
        ...Array.from({ length: config.DISPATCH_CONCURRENCY }, (_, i) => dispatchLoop(i)),
        housekeeping(),
      ];
    },
    /** Finishes the step in hand, then stops. Unfinished orders stay in the table for the next process. */
    async stop() {
      running = false;
      events.local.off('dispatch', wakeOne);
      for (const wake of [...sleepers, ...maintenance]) wake();
      await Promise.all(tasks);
    },
  };
}
