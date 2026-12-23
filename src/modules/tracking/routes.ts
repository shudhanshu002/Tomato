import { z } from 'zod';
import { bearer, currentUser, type Guard, unauthorized } from '../../platform/auth.ts';
import type { App } from '../../platform/http.ts';
import type { Tokens } from '../identity/tokens.ts';
import type { Orders } from '../orders/service.ts';
import type { Tracking } from './service.ts';

const params = z.object({ id: z.string() });

export function trackingRoutes(app: App, tracking: Tracking, orders: Orders, tokens: Tokens, guard: Guard) {
  app.get(
    '/api/orders/:id/track',
    {
      schema: {
        tags: ['tracking'],
        summary: 'Live updates for one order (server-sent events)',
        description: [
          'Sends `snapshot` at once, then `status`, `location` and `eta` as they happen, and `end` when the order is finished.',
          'Every event carries `status`, `rider_location`, `eta_seconds` and `eta_at`.',
          'A null location clears the map marker. The stream sends a heartbeat comment every 15 seconds. Reconnect for a fresh snapshot and timeline.',
          'Sign in with a bearer token. Browsers, which cannot send headers here, use `?ticket=` from `POST /api/orders/{id}/track-ticket`.',
          '`?token=` with a normal token also works, but a ticket is safer because URLs end up in logs.',
        ].join('\n\n'),
        security: [{ bearer: [] }, { trackingTicket: [] }, { trackingToken: [] }],
        params,
        querystring: z.object({ ticket: z.string().optional(), token: z.string().optional() }),
      },
    },
    async (req, reply) => {
      const { ticket, token } = req.query;
      const given = bearer(req) ?? token;
      req.user = ticket
        ? await tokens.verifyTrackTicket(ticket, req.params.id)
        : given
          ? await tokens.verifyUser(given)
          : null;
      if (!req.user) throw unauthorized();
      const order = await orders.getFor(req.user, req.params.id);

      reply.hijack();
      reply.raw.writeHead(200, {
        ...(reply.getHeaders() as Record<string, string>),
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        // Without this, nginx-style proxies hold events back until a buffer fills.
        'x-accel-buffering': 'no',
        connection: 'keep-alive',
      });
      reply.raw.write('retry: 2000\n\n');
      await tracking.stream(order.id, reply.raw, req.user.role === 'rider' ? req.user.id : null);
    },
  );

  app.post(
    '/api/orders/:id/track-ticket',
    {
      onRequest: guard(),
      schema: {
        tags: ['tracking'],
        summary: 'A one-minute pass that opens this order’s stream',
        security: [{ bearer: [] }],
        params,
        response: { 200: z.object({ ticket: z.string(), expires_in: z.number() }) },
      },
    },
    async (req) => {
      const user = currentUser(req);
      const order = await orders.getFor(user, req.params.id);
      return { ticket: await tokens.signTrackTicket(user, order.id), expires_in: 60 };
    },
  );
}
