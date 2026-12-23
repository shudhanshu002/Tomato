import type { Ctx } from '../../platform/context.ts';
import type { Events } from '../../platform/events.ts';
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

  /** Sleeps, unless something in this process says there is work. */
  const idle = (ms: number) =>
    new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        sleepers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      sleepers.add(wake);
    });
  const wakeAll = () => {
    for (const wake of [...sleepers]) wake();
  };

  async function dispatchLoop() {
    while (running) {
      try {
        if ((await dispatch.step()) === 'idle') await idle(IDLE_MS);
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
        if (second % 60 === 0) await orders.expireUnpaid(config.UNPAID_EXPIRES_MINUTES);
        if (second % 3600 === 0) await orders.forgetOldKeys();
      } catch (err) {
        log.error({ err }, 'dispatch housekeeping failed');
      }
      const until = Date.now() + 1_000;
      while (running && Date.now() < until) await idle(until - Date.now());
    }
  }

  return {
    start() {
      running = true;
      events.local.on('dispatch', wakeAll);
      tasks = [...Array.from({ length: config.DISPATCH_CONCURRENCY }, dispatchLoop), housekeeping()];
    },
    /** Finishes the step in hand, then stops. Unfinished orders stay in the table for the next process. */
    async stop() {
      running = false;
      events.local.off('dispatch', wakeAll);
      wakeAll();
      await Promise.all(tasks);
    },
  };
}
