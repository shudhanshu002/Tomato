import { z } from 'zod';
import { currentUser, type Guard } from '../../platform/auth.ts';
import { AppError, forbidden } from '../../platform/errors.ts';
import type { App } from '../../platform/http.ts';
import { point, rupees, toRupees } from '../../platform/schemas.ts';
import { dropoff, type Order, type Orders, pickup } from './service.ts';
import { STATUSES } from './transitions.ts';

const time = z.string().nullable();

export const orderView = z.object({
  id: z.string(),
  status: z.enum(STATUSES),
  total: z.number(),
  payment_status: z.enum(['PENDING', 'PAID', 'REFUND_DUE']),
  customer_id: z.string(),
  restaurant_id: z.string(),
  rider_id: z.string().nullable(),
  notes: z.string().nullable(),
  pickup: point,
  dropoff: point,
  created_at: z.string(),
  promised_at: time,
  accepted_at: time,
  ready_at: time,
  assigned_at: time,
  picked_up_at: time,
  delivered_at: time,
  cancelled_at: time,
});

const iso = (d: Date | null) => d?.toISOString() ?? null;

export const toView = (o: Order): z.output<typeof orderView> => ({
  id: o.id,
  status: o.status,
  total: toRupees(o.total_paise),
  payment_status: o.payment_status,
  customer_id: o.customer_id,
  restaurant_id: o.restaurant_id,
  rider_id: o.rider_id,
  notes: o.notes,
  pickup: pickup(o),
  dropoff: dropoff(o),
  created_at: o.created_at.toISOString(),
  promised_at: iso(o.promised_at),
  accepted_at: iso(o.accepted_at),
  ready_at: iso(o.ready_at),
  assigned_at: iso(o.assigned_at),
  picked_up_at: iso(o.picked_up_at),
  delivered_at: iso(o.delivered_at),
  cancelled_at: iso(o.cancelled_at),
});

const item = z.object({ name: z.string(), quantity: z.number(), price: z.number() });
const menuItem = z.object({ id: z.string(), name: z.string(), price: z.number() });

const newOrder = z.object({
  restaurant_id: z.string().min(1),
  items: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(200).optional(),
        menu_item_id: z.string().optional(),
        quantity: z.int().min(1).max(100).describe('Taken as 1 when left out'),
        price: rupees.optional().describe('Price of one, in rupees. Ignored when the item is on the menu.'),
      }),
    )
    .min(1)
    .max(50),
  dropoff: point.optional().describe('Where to deliver. Defaults to a point about 2 km away.'),
  notes: z.string().max(500).optional(),
});

type Fields = Record<string, unknown>;
const isFields = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);

function rename(o: Fields, names: Record<string, string>) {
  for (const [from, to] of Object.entries(names))
    if (o[to] === undefined && o[from] !== undefined) o[to] = o[from];
}

const DROPOFF_NAMES = [
  'dropoff_location',
  'dropoffLocation',
  'delivery_location',
  'deliveryLocation',
  'delivery_address',
  'deliveryAddress',
  'drop',
  'location',
];

/**
 * Other common spellings of the same fields. The documented names win when both are present. Nothing is guessed about
 * values: a wrong number is still refused, and a delivery address that is only text cannot be placed on a map.
 */
function acceptAliases(body: unknown) {
  if (!isFields(body)) return;
  rename(body, { restaurantId: 'restaurant_id' });
  for (const name of DROPOFF_NAMES)
    if (body.dropoff === undefined && isFields(body[name])) body.dropoff = body[name];
  if (body.dropoff === undefined && (body.dropoff_lat !== undefined || body.dropoff_lng !== undefined))
    body.dropoff = { lat: body.dropoff_lat, lng: body.dropoff_lng };
  if (isFields(body.dropoff)) rename(body.dropoff, { latitude: 'lat', longitude: 'lng', lon: 'lng' });

  if (!Array.isArray(body.items)) return;
  body.items = body.items.map((i: unknown) => (typeof i === 'string' ? { name: i } : i));
  for (const i of body.items as unknown[]) {
    if (!isFields(i)) continue;
    rename(i, {
      qty: 'quantity',
      unit_price: 'price',
      unitPrice: 'price',
      menuItemId: 'menu_item_id',
      item_id: 'menu_item_id',
      itemId: 'menu_item_id',
      id: 'menu_item_id',
      sku: 'menu_item_id',
      title: 'name',
    });
    if (typeof i.menu_item_id === 'number') i.menu_item_id = String(i.menu_item_id);
    // An item with something to identify it and no quantity means one of it.
    if (i.quantity === undefined && (i.name !== undefined || i.menu_item_id !== undefined)) i.quantity = 1;
  }
}

const idParam = z.object({ id: z.string() });
const bearer = [{ bearer: [] }];

export interface OrderExtras {
  eta_seconds: number | null;
  eta_at: string | null;
  rider_location: { lat: number; lng: number; at: string } | null;
}

const fullView = orderView.extend({
  eta_seconds: z.number().nullable(),
  eta_at: z.string().nullable(),
  rider_location: point.extend({ at: z.string() }).nullable(),
  items: z.array(item),
  timeline: z.array(z.object({ event: z.string(), at: z.string() })),
});

export function orderRoutes(
  app: App,
  orders: Orders,
  guard: Guard,
  extras: (o: Order) => Promise<OrderExtras>,
) {
  app.post(
    '/api/orders',
    {
      onRequest: guard('customer'),
      preValidation: async (req) => {
        const key = req.headers['idempotency-key']?.trim();
        if (!key) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header');
        if (key.length > 200)
          throw new AppError(400, 'IDEMPOTENCY_KEY_TOO_LONG', 'Use at most 200 characters');
        acceptAliases(req.body);
      },
      schema: {
        tags: ['orders'],
        summary: 'Place an order',
        description:
          'Needs an `Idempotency-Key` header. The same key and body always returns the same order, ' +
          'marked `Idempotent-Replayed: true`. The same key with another body is refused with 422.',
        security: bearer,
        headers: z.object({ 'idempotency-key': z.string().trim().min(1).max(200) }),
        body: newOrder,
        response: { 201: orderView },
      },
    },
    async (req, reply) => {
      const key = req.headers['idempotency-key'];
      const { order, replayed } = await orders.create(currentUser(req), key, req.body);
      if (replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(201).send(toView(order));
    },
  );

  app.get(
    '/api/orders',
    {
      onRequest: guard(),
      schema: {
        tags: ['orders'],
        summary: 'Your orders, newest first. Admins see everyone’s.',
        security: bearer,
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(200).default(50),
          live: z
            .enum(['true', 'false'])
            .default('false')
            .describe('Leave out delivered and cancelled orders'),
        }),
        response: { 200: z.object({ orders: z.array(orderView) }) },
      },
    },
    async (req) => {
      const rows = await orders.list(currentUser(req), req.query.limit, req.query.live === 'true');
      return { orders: rows.map(toView) };
    },
  );

  app.get(
    '/api/orders/:id',
    {
      onRequest: guard(),
      schema: {
        tags: ['orders'],
        summary: 'One order with its items, timeline, rider position and ETA',
        security: bearer,
        params: idParam,
        response: { 200: fullView },
      },
    },
    async (req) => {
      const order = await orders.getFor(currentUser(req), req.params.id, true);
      const [more, items, timeline] = await Promise.all([
        extras(order),
        orders.items(order.id),
        orders.timeline(order.id),
      ]);
      return { ...toView(order), ...more, items, timeline };
    },
  );

  app.post(
    '/api/orders/:id/status',
    {
      onRequest: guard(),
      schema: {
        tags: ['orders'],
        summary: 'Move an order to its next status',
        description:
          'PLACED → ACCEPTED → READY by the restaurant, then PICKED_UP → DELIVERED by the assigned rider. ' +
          'Customers may cancel until the food is READY, the restaurant until pickup. ' +
          'Accepting an unpaid order returns 409 PAYMENT_REQUIRED.',
        security: bearer,
        params: idParam,
        body: z.object({ status: z.enum(STATUSES) }),
        response: { 200: orderView },
      },
    },
    async (req) => toView(await orders.changeStatus(currentUser(req), req.params.id, req.body.status)),
  );

  app.get(
    '/api/restaurants/:id/menu',
    {
      schema: {
        tags: ['restaurants'],
        summary: 'Menu and prices',
        params: idParam,
        response: { 200: z.object({ items: z.array(menuItem) }) },
      },
    },
    async (req) => ({ items: await orders.menu(req.params.id) }),
  );

  app.put(
    '/api/restaurants/:id/menu',
    {
      onRequest: guard('restaurant', 'admin'),
      schema: {
        tags: ['restaurants'],
        summary: 'Add items or change their prices',
        security: bearer,
        params: idParam,
        body: z.object({
          items: z
            .array(z.object({ name: z.string().trim().min(1).max(200), price: rupees }))
            .min(1)
            .max(200),
        }),
        response: { 200: z.object({ items: z.array(menuItem) }) },
      },
    },
    async (req) => {
      const user = currentUser(req);
      if (user.role !== 'admin' && user.id !== req.params.id) throw forbidden('This is not your restaurant');
      const names = req.body.items.map((i) => i.name.toLowerCase());
      if (new Set(names).size !== names.length) {
        throw new AppError(422, 'DUPLICATE_ITEM', 'An item name appears twice');
      }
      return { items: await orders.saveMenu(req.params.id, req.body.items) };
    },
  );
}
