import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { currentUser, type Guard } from '../../platform/auth.ts';
import { forbidden } from '../../platform/errors.ts';
import type { App } from '../../platform/http.ts';
import { point } from '../../platform/schemas.ts';
import { orderView, toView } from '../orders/routes.ts';
import type { Orders } from '../orders/service.ts';
import type { Dispatch } from './service.ts';

const offer = z.object({
  offer_id: z.string(),
  order_id: z.string(),
  distance_m: z.number(),
  batched: z.boolean().describe('Same restaurant and direction as an order this rider is already collecting'),
  expires_at: z.string(),
  pickup: point,
  dropoff: point,
});

const params = z.object({ id: z.string() });
const offerParams = z.object({ id: z.string(), offerId: z.string() });

export function dispatchRoutes(app: App, dispatch: Dispatch, orders: Orders, guard: Guard) {
  const security = [{ bearer: [] }];
  const onRequest = [
    guard('rider'),
    async (req: FastifyRequest) => {
      if (currentUser(req).id !== (req.params as { id: string }).id)
        throw forbidden('These are not your offers');
    },
  ];

  app.get(
    '/api/riders/:id/offers',
    {
      onRequest,
      schema: {
        tags: ['riders'],
        summary: 'Offers waiting for your answer',
        security,
        params,
        response: { 200: z.object({ offers: z.array(offer) }) },
      },
    },
    async (req) => ({
      offers: (await dispatch.openOffers(req.params.id)).map((o) => ({
        offer_id: o.offer_id,
        order_id: o.order_id,
        distance_m: o.distance_m,
        batched: o.batched,
        expires_at: o.expires_at.toISOString(),
        pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
        dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
      })),
    }),
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      onRequest,
      schema: {
        tags: ['riders'],
        summary: 'Take the order',
        description: 'Safe to repeat. After 30 seconds the answer is 409 OFFER_EXPIRED.',
        security,
        params: offerParams,
        response: {
          200: z.object({
            accepted: z.boolean(),
            offer_id: z.string(),
            order_id: z.string(),
            order: orderView,
          }),
        },
      },
    },
    async (req) => {
      const { order } = await dispatch.accept(req.params.id, req.params.offerId);
      return {
        accepted: true,
        offer_id: req.params.offerId,
        order_id: order.id,
        order: toView(await orders.get(order.id)),
      };
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/decline',
    {
      onRequest,
      schema: {
        tags: ['riders'],
        summary: 'Pass, so the next rider is asked straight away',
        security,
        params: offerParams,
        response: { 200: z.object({ declined: z.boolean() }) },
      },
    },
    async (req) => {
      await dispatch.decline(req.params.id, req.params.offerId);
      return { declined: true };
    },
  );
}
