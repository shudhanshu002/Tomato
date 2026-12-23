import { createHash } from 'node:crypto';
import type { Ctx } from '../../platform/context.ts';
import { tx } from '../../platform/db.ts';
import { AppError, conflict, notFound } from '../../platform/errors.ts';
import type { Events } from '../../platform/events.ts';
import { toRupees } from '../../platform/schemas.ts';
import { lockOrder, promiseMinutes, record } from '../orders/service.ts';

export interface PaymentEvent {
  id: string;
  data: { order_id: string; amount: number };
}

export function createPayments({ db }: Ctx, events: Events) {
  async function paymentSucceeded(event: PaymentEvent, raw: Buffer): Promise<{ duplicate: boolean }> {
    const { order_id: orderId, amount } = event.data;
    const hash = createHash('sha256').update(raw).digest('hex');

    const result = await tx(db, async (c) => {
      // The order lock also queues up parallel deliveries of the same event.
      const order = await lockOrder(c, orderId);
      if (!order) throw notFound('Order');

      const { rows } = await c.query<{ body_hash: string }>(
        'SELECT body_hash FROM payment_events WHERE id = $1',
        [event.id],
      );
      if (rows[0]) {
        if (rows[0].body_hash === hash) return { duplicate: true };
        throw conflict('EVENT_ID_REUSED', 'This event id was already received with different content');
      }
      // Compare against the exact total exposed by the API. Rounding the payment can hide a mismatch.
      if (amount !== toRupees(order.total_paise)) {
        throw new AppError(422, 'AMOUNT_MISMATCH', 'The amount does not match the order total', {
          expected: toRupees(order.total_paise),
          received: amount,
        });
      }

      const outcome =
        order.payment_status !== 'PENDING'
          ? 'ALREADY_PAID'
          : order.status === 'CANCELLED'
            ? 'REFUND_DUE'
            : 'PAID';
      await c.query(
        'INSERT INTO payment_events(id, order_id, amount_paise, body_hash, outcome) VALUES ($1,$2,$3,$4,$5)',
        [event.id, orderId, order.total_paise, hash, outcome],
      );
      if (outcome !== 'ALREADY_PAID') {
        await c.query(
          `UPDATE orders SET payment_status = $2, paid_at = now(), promised_at = now() + $3 * interval '1 minute'
           WHERE id = $1`,
          [orderId, outcome, promiseMinutes(order)],
        );
        await record(c, orderId, outcome, null);
      }
      return { duplicate: false };
    }).catch((err) => {
      // The same event id aimed at two different orders at once: the primary key picks one.
      if ((err as { constraint?: string }).constraint === 'payment_events_pkey') {
        throw conflict('EVENT_ID_REUSED', 'This event id was already received with different content');
      }
      throw err;
    });
    if (!result.duplicate) events.orderChanged(orderId);
    return result;
  }
  return { paymentSucceeded };
}

export type Payments = ReturnType<typeof createPayments>;
