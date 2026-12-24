import type { Tx } from '../../platform/db.ts';

/** Called inside the transaction that makes an order READY, so the job exists if and only if the order is. */
export async function enqueue(c: Tx, orderId: string) {
  await c.query('INSERT INTO dispatch_jobs(order_id) VALUES ($1) ON CONFLICT DO NOTHING', [orderId]);
}

/** Frees the slot of a rider who has just delivered. */
export async function releaseActiveSlot(c: Tx, riderId: string) {
  await c.query('UPDATE riders SET active = active - 1 WHERE id = $1', [riderId]);
}

/** A cancelled order holds either an open offer or an assigned rider, never both. Returns who lost an offer. */
export async function withdraw(c: Tx, orderId: string, riderId: string | null) {
  if (riderId) {
    await releaseActiveSlot(c, riderId);
    return null;
  }
  const { rows } = await c.query<{ id: string }>(
    `WITH gone AS (
       UPDATE offers SET status = 'WITHDRAWN' WHERE order_id = $1 AND status = 'PENDING' RETURNING rider_id)
     UPDATE riders SET reserved = reserved - 1 FROM gone WHERE riders.id = gone.rider_id RETURNING riders.id`,
    [orderId],
  );
  return rows[0]?.id ?? null;
}
