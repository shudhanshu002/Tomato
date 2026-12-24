import type { ServerResponse } from 'node:http';
import type { Ctx } from '../../platform/context.ts';
import { offersChannel } from '../../platform/events.ts';
import { metrics } from '../../platform/metrics.ts';
import type { Hub } from '../tracking/hub.ts';
import { offerView } from './routes.ts';
import type { Dispatch } from './service.ts';

const RECHECK_MS = 15_000;

/**
 * Pushes a rider's open offers the moment they change, on whichever API instance the rider is connected to.
 * Every message is the whole list, so a missed or repeated one does no harm and reconnecting needs no replay.
 */
export function createOfferStreams({ log }: Ctx, dispatch: Dispatch, hub: Hub) {
  const open = new Set<() => void>();

  async function stream(riderId: string, res: ServerResponse): Promise<void> {
    let closed = false;
    let reading = false;
    let again = false;
    let sent = '';
    let leave = () => {};

    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      leave();
      open.delete(close);
      metrics.offerStreams.dec();
      res.end();
    };

    // One read at a time. News that arrives meanwhile, or while the phone is slow, costs one more look, not a queue.
    const refresh = async () => {
      if (closed) return;
      if (reading || res.writableNeedDrain) {
        again = true;
        return;
      }
      reading = true;
      try {
        do {
          again = false;
          const data = JSON.stringify({ offers: (await dispatch.openOffers(riderId)).map(offerView) });
          if (closed) return;
          if (data !== sent) res.write(`event: offers\ndata: ${data}\n\n`);
          sent = data;
        } while (again && !res.writableNeedDrain);
      } catch (err) {
        log.warn({ err, rider_id: riderId }, 'could not read offers for a stream');
      } finally {
        reading = false;
      }
    };
    res.on('drain', () => {
      if (again) void refresh();
    });

    // Keeps proxies from closing a quiet stream, and catches anything Pub/Sub dropped.
    const timer = setInterval(() => {
      if (!res.writableNeedDrain) res.write(': still here\n\n');
      void refresh();
    }, RECHECK_MS);
    open.add(close);
    metrics.offerStreams.inc();
    res.on('close', close);
    res.on('error', close);

    // Listen first, then read. The other way round, an offer made in between would be missed.
    const stop = await hub.subscribe(offersChannel(riderId), () => void refresh());
    if (closed) return stop();
    leave = stop;
    await refresh();
  }

  return {
    stream,
    closeAll() {
      for (const close of [...open]) close();
    },
  };
}

export type OfferStreams = ReturnType<typeof createOfferStreams>;
