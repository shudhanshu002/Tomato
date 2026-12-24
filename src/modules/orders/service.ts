import { createHash } from 'node:crypto';
import type { Ctx } from '../../platform/context.ts';
import { type Queryable, type Tx, tx } from '../../platform/db.ts';
import { AppError, conflict, forbidden, notFound } from '../../platform/errors.ts';
import type { Events } from '../../platform/events.ts';
import { distanceM, offset } from '../../platform/geo.ts';
import { newId } from '../../platform/ids.ts';
import { type Point, toPaise, toRupees } from '../../platform/schemas.ts';
import { enqueue, releaseActiveSlot, withdraw } from '../dispatch/queue.ts';
import type { User } from '../identity/tokens.ts';
import { nextStatuses, rolesFor, type Status } from './transitions.ts';

export interface Order {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: Status;
  payment_status: 'PENDING' | 'PAID' | 'REFUND_DUE';
  total_paise: number;
  notes: string | null;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  prep_minutes: number;
  created_at: Date;
  paid_at: Date | null;
  promised_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
}

export interface NewOrder {
  restaurant_id: string;
  items: {
    menu_item_id?: string | undefined;
    name?: string | undefined;
    quantity: number;
    price?: number | undefined;
  }[];
  dropoff?: Point | undefined;
  notes?: string | undefined;
}

export const pickup = (o: Order): Point => ({ lat: o.pickup_lat, lng: o.pickup_lng });
export const dropoff = (o: Order): Point => ({ lat: o.dropoff_lat, lng: o.dropoff_lng });

const STAMP: Partial<Record<Status, keyof Order>> = {
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
};

export const record = (c: Tx, orderId: string, kind: string, actorId: string | null) =>
  c.query('INSERT INTO order_events(order_id, kind, actor_id) VALUES ($1,$2,$3)', [orderId, kind, actorId]);

export async function lockOrder(c: Tx, id: string): Promise<Order | undefined> {
  return (await c.query<Order>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id])).rows[0];
}

/** In rupees. Only for restaurants made by the test hook, which have no menu to look a price up in. */
const TEST_PRICE = 100;

export function createOrders({ db, config }: Ctx, events: Events) {
  /** Works out each line's price. The menu wins over whatever price the client sent. */
  async function priceItems(c: Queryable, input: NewOrder) {
    const { rows: menu } = await c.query<{ id: string; name: string; price_paise: number }>(
      'SELECT id, name, price_paise FROM menu_items WHERE restaurant_id = $1',
      [input.restaurant_id],
    );
    // Hook accounts have no email. A restaurant that signed up always needs a real price.
    const testKitchen =
      config.EVAL_ENABLED &&
      !menu.length &&
      input.items.some((i) => i.price === undefined) &&
      (await c.query('SELECT 1 FROM users WHERE id = $1 AND email IS NULL', [input.restaurant_id])).rowCount;
    return input.items.map((item, i) => {
      const listed =
        (item.menu_item_id && menu.find((m) => m.id === item.menu_item_id)) ||
        menu.find((m) => m.name.toLowerCase() === item.name?.toLowerCase());
      const name = listed?.name ?? item.name ?? item.menu_item_id;
      const paise =
        listed?.price_paise ??
        (item.price === undefined ? (testKitchen ? toPaise(TEST_PRICE) : undefined) : toPaise(item.price));
      if (!name || paise === undefined) {
        throw new AppError(422, 'ITEM_NOT_PRICED', 'An item is not on the menu and has no price', [
          { field: `items.${i}`, message: 'send a name and a price, or a menu_item_id from the menu' },
        ]);
      }
      return { name, quantity: item.quantity, paise };
    });
  }

  async function create(customer: User, key: string, input: NewOrder) {
    const bodyHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');

    const result = await tx(db, async (c) => {
      // A parallel request with the same key waits on this insert until the first one commits.
      const claimed = await c.query(
        'INSERT INTO idempotency_keys(customer_id, key, body_hash) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
        [customer.id, key, bodyHash],
      );
      if (!claimed.rowCount) {
        const { rows } = await c.query<{ body_hash: string; order_id: string }>(
          'SELECT body_hash, order_id FROM idempotency_keys WHERE customer_id = $1 AND key = $2',
          [customer.id, key],
        );
        if (rows[0]?.body_hash !== bodyHash) {
          throw new AppError(
            422,
            'IDEMPOTENCY_KEY_REUSED',
            'This Idempotency-Key was already used for a different order',
          );
        }
        return { id: rows[0].order_id, replayed: true };
      }

      const { rows } = await c.query<{ lat: number; lng: number; prep_minutes: number }>(
        'SELECT lat, lng, prep_minutes FROM restaurants WHERE id = $1',
        [input.restaurant_id],
      );
      const restaurant = rows[0];
      if (!restaurant) throw notFound('Restaurant');

      const items = await priceItems(c, input);
      const total = items.reduce((sum, i) => sum + i.paise * i.quantity, 0);
      if (total <= 0) throw new AppError(422, 'EMPTY_TOTAL', 'The order total must be more than zero');
      if (total > 1e9) throw new AppError(422, 'TOTAL_TOO_LARGE', 'The order total is too large');
      const to = input.dropoff ?? offset(restaurant, 1400, 1400);

      const id = newId('ord');
      await c.query(
        `INSERT INTO orders(id, customer_id, restaurant_id, total_paise, notes, pickup_lat, pickup_lng,
                            dropoff_lat, dropoff_lng, prep_minutes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          id,
          customer.id,
          input.restaurant_id,
          total,
          input.notes ?? null,
          restaurant.lat,
          restaurant.lng,
          to.lat,
          to.lng,
          restaurant.prep_minutes,
        ],
      );
      await c.query(
        `INSERT INTO order_items(order_id, position, name, quantity, price_paise)
         SELECT $1, n, name, quantity, paise
         FROM unnest($2::text[], $3::int[], $4::int[]) WITH ORDINALITY x(name, quantity, paise, n)`,
        [id, items.map((i) => i.name), items.map((i) => i.quantity), items.map((i) => i.paise)],
      );
      await c.query('UPDATE idempotency_keys SET order_id = $3 WHERE customer_id = $1 AND key = $2', [
        customer.id,
        key,
        id,
      ]);
      await record(c, id, 'PLACED', customer.id);
      return { id, replayed: false };
    });
    return { order: await get(result.id), replayed: result.replayed };
  }

  async function get(id: string): Promise<Order> {
    const { rows } = await db.query<Order>('SELECT * FROM orders WHERE id = $1', [id]);
    if (!rows[0]) throw notFound('Order');
    return rows[0];
  }

  /** Someone else's order answers exactly like one that does not exist, so ids cannot be probed. */
  function isParty(user: User, order: Order) {
    return (
      user.role === 'admin' ||
      (user.role === 'customer' && user.id === order.customer_id) ||
      (user.role === 'restaurant' && user.id === order.restaurant_id) ||
      (user.role === 'rider' && user.id === order.rider_id)
    );
  }

  async function getFor(user: User, id: string, allowOfferPreview = false): Promise<Order> {
    const order = await get(id);
    if (isParty(user, order)) return order;
    if (allowOfferPreview && user.role === 'rider') {
      const { rowCount } = await db.query(
        `SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 AND status = 'PENDING'
         AND expires_at > clock_timestamp()`,
        [id, user.id],
      );
      if (rowCount) return order;
    }
    throw notFound('Order');
  }

  async function list(user: User, limit: number, liveOnly: boolean): Promise<Order[]> {
    const column = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id', admin: null }[
      user.role
    ];
    const { rows } = await db.query<Order>(
      `SELECT * FROM orders
       WHERE ${column ? `${column} = $2` : '$2::text IS NOT NULL'}
         ${liveOnly ? `AND status NOT IN ('DELIVERED', 'CANCELLED')` : ''}
       ORDER BY created_at DESC LIMIT $1`,
      [limit, user.id],
    );
    return rows;
  }

  function assertParty(user: User, order: Order, to: Status) {
    if (!isParty(user, order)) throw notFound('Order');
    if (user.role === 'customer' && to !== 'CANCELLED')
      throw forbidden('A customer can only cancel an order');
  }

  async function changeStatus(user: User, id: string, to: Status): Promise<Order> {
    const { updated, freed, lostOffer } = await tx(db, async (c) => {
      const order = await lockOrder(c, id);
      if (!order) throw notFound('Order');
      assertParty(user, order, to);

      const roles = rolesFor(order.status, to);
      if (!roles) {
        throw conflict('ILLEGAL_TRANSITION', `An order cannot go from ${order.status} to ${to}`, {
          from: order.status,
          to,
          allowed: nextStatuses(order.status),
        });
      }
      if (!roles.includes(user.role)) throw forbidden(`This needs the role ${roles.join(' or ')}`);
      if (to === 'ACCEPTED' && order.payment_status !== 'PAID') {
        throw conflict('PAYMENT_REQUIRED', 'The order has not been paid yet');
      }

      const refund = to === 'CANCELLED' && order.payment_status === 'PAID';
      // Capture this transition while holding the lock. A read after commit could see the next one.
      const { rows } = await c.query<Order>(
        `UPDATE orders SET status = $2, ${STAMP[to]} = clock_timestamp()
         ${refund ? `, payment_status = 'REFUND_DUE'` : ''} WHERE id = $1 AND status = $3 RETURNING *`,
        [id, to, order.status],
      );
      if (!rows[0]) throw conflict('ILLEGAL_TRANSITION', 'The order status changed');
      await record(c, id, to, user.id);
      if (refund) await record(c, id, 'REFUND_DUE', null);

      if (to === 'READY') await enqueue(c, id);
      if (to === 'DELIVERED' && order.rider_id) await releaseActiveSlot(c, order.rider_id);
      const lostOffer = to === 'CANCELLED' ? await withdraw(c, id, order.rider_id) : null;
      return {
        updated: rows[0],
        lostOffer,
        freed: to === 'DELIVERED' || (to === 'CANCELLED' && order.status === 'READY'),
      };
    });

    events.orderChanged(id);
    if (updated.rider_id && (to === 'PICKED_UP' || to === 'DELIVERED')) events.routeChanged(updated.rider_id);
    if (to === 'READY') events.dispatchNeeded();
    if (freed) events.slotFreed();
    if (lostOffer) events.offersChanged(lostOffer);
    return updated;
  }

  /** Cancels orders that were never paid. Money that still arrives later is marked for refund. */
  async function expireUnpaid(olderThanMinutes: number): Promise<number> {
    const { rows } = await db.query<{ id: string }>(
      `WITH stale AS (
         SELECT id FROM orders
         WHERE status = 'PLACED' AND payment_status = 'PENDING'
           AND created_at < now() - $1 * interval '1 minute'
         ORDER BY created_at LIMIT 200 FOR UPDATE SKIP LOCKED),
       gone AS (
         UPDATE orders SET status = 'CANCELLED', cancelled_at = now()
         FROM stale WHERE orders.id = stale.id RETURNING orders.id)
       INSERT INTO order_events(order_id, kind) SELECT id, 'CANCELLED' FROM gone RETURNING order_id AS id`,
      [olderThanMinutes],
    );
    for (const { id } of rows) events.orderChanged(id);
    return rows.length;
  }

  /** The customer has paid and nobody is cooking. Give up for them and mark the money for refund. */
  async function expireUnanswered(olderThanMinutes: number): Promise<number> {
    const { rows } = await db.query<{ id: string }>(
      `WITH stale AS (
         SELECT id FROM orders
         WHERE status = 'PLACED' AND payment_status = 'PAID'
           AND paid_at < now() - $1 * interval '1 minute'
         ORDER BY paid_at LIMIT 200 FOR UPDATE SKIP LOCKED),
       gone AS (
         UPDATE orders SET status = 'CANCELLED', payment_status = 'REFUND_DUE', cancelled_at = now()
         FROM stale WHERE orders.id = stale.id RETURNING orders.id),
       history AS (
         INSERT INTO order_events(order_id, kind)
         SELECT id, kind FROM gone CROSS JOIN (VALUES (1, 'CANCELLED'), (2, 'REFUND_DUE')) AS e(n, kind)
         ORDER BY id, n)
       SELECT id FROM gone`,
      [olderThanMinutes],
    );
    for (const { id } of rows) events.orderChanged(id);
    return rows.length;
  }

  /** Accepted, but still not ready half an hour after the kitchen said it would be. */
  async function overdueInKitchen(): Promise<number> {
    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*) AS n FROM orders
       WHERE status = 'ACCEPTED' AND accepted_at < now() - (prep_minutes + 30) * interval '1 minute'`,
    );
    return rows[0]!.n;
  }

  /** A client retries within minutes. After a week a key is only taking up space. */
  const forgetOldKeys = () =>
    db.query(`DELETE FROM idempotency_keys WHERE created_at < now() - interval '7 days'`);

  async function items(orderId: string) {
    const { rows } = await db.query<{ name: string; quantity: number; price_paise: number }>(
      'SELECT name, quantity, price_paise FROM order_items WHERE order_id = $1 ORDER BY position',
      [orderId],
    );
    return rows.map((r) => ({ name: r.name, quantity: r.quantity, price: toRupees(r.price_paise) }));
  }

  async function timeline(orderId: string, afterId = 0) {
    const { rows } = await db.query<{ id: number; kind: string; at: Date }>(
      'SELECT id, kind, at FROM order_events WHERE order_id = $1 AND id > $2 ORDER BY id',
      [orderId, afterId],
    );
    return rows.map((r) => ({ id: r.id, event: r.kind, at: r.at.toISOString() }));
  }

  // Read both from one PostgreSQL snapshot so a new event cannot carry an older order's coordinates or ETA.
  async function trackingState(id: string, afterId: number, viewer?: User) {
    type Change = { id: number; event: string; at: string };
    const { rows } = await db.query<Order & { changes: Change[] }>(
      `SELECT o.*, ARRAY(
         SELECT json_build_object('id', e.id, 'event', e.kind, 'at', e.at)
         FROM order_events e WHERE e.order_id=o.id AND e.id>$2 ORDER BY e.id
       ) AS changes FROM orders o WHERE o.id=$1`,
      [id, afterId],
    );
    if (!rows[0]) throw notFound('Order');
    const { changes, ...order } = rows[0];
    if (viewer && !isParty(viewer, order)) throw notFound('Order');
    return { order, changes: changes.map((e) => ({ ...e, at: new Date(e.at).toISOString() })) };
  }

  async function menu(restaurantId: string) {
    const { rowCount } = await db.query('SELECT 1 FROM restaurants WHERE id = $1', [restaurantId]);
    if (!rowCount) throw notFound('Restaurant');
    const { rows } = await db.query<{ id: string; name: string; price_paise: number }>(
      'SELECT id, name, price_paise FROM menu_items WHERE restaurant_id = $1 ORDER BY name',
      [restaurantId],
    );
    return rows.map((r) => ({ id: r.id, name: r.name, price: toRupees(r.price_paise) }));
  }

  async function saveMenu(restaurantId: string, list: { name: string; price: number }[]) {
    await db.query(
      `INSERT INTO menu_items(id, restaurant_id, name, price_paise)
       SELECT id, $1, name, paise FROM unnest($2::text[], $3::text[], $4::int[]) x(id, name, paise)
       ON CONFLICT (restaurant_id, lower(name)) DO UPDATE SET price_paise = excluded.price_paise`,
      [
        restaurantId,
        list.map(() => newId('itm')),
        list.map((i) => i.name),
        list.map((i) => toPaise(i.price)),
      ],
    );
    return menu(restaurantId);
  }

  return {
    create,
    get,
    getFor,
    list,
    changeStatus,
    expireUnpaid,
    expireUnanswered,
    overdueInKitchen,
    forgetOldKeys,
    items,
    timeline,
    trackingState,
    menu,
    saveMenu,
  };
}

export type Orders = ReturnType<typeof createOrders>;

/** What we promise at payment: accept, cook, find a rider, ride, and a little slack. */
export function promiseMinutes(o: Order): number {
  const rideMinutes = (distanceM(pickup(o), dropoff(o)) * 1.35) / 1000 / (18 / 60);
  return Math.ceil(2 + o.prep_minutes + 4 + rideMinutes + 5);
}
