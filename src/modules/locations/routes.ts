import { z } from 'zod';
import { currentUser, type Guard } from '../../platform/auth.ts';
import { AppError, forbidden } from '../../platform/errors.ts';
import type { App } from '../../platform/http.ts';
import type { Locations } from './service.ts';

export function locationRoutes(app: App, locations: Locations, guard: Guard) {
  app.post(
    '/api/riders/:id/location',
    {
      onRequest: guard('rider'),
      preValidation: async (req) => {
        const body = req.body as Record<string, unknown> | null | undefined;
        if (typeof body !== 'object' || body === null) return;
        body.lat ??= body.latitude;
        body.lng ??= body.longitude ?? body.lon;
      },
      schema: {
        tags: ['riders'],
        summary: 'Report where you are, every 5 seconds',
        description: 'The first ping brings a rider online. After 60 seconds without one they are offline.',
        security: [{ bearer: [] }],
        params: z.object({ id: z.string() }),
        body: z.object({
          // Redis GEO stops at the edge of the web map, a little short of the poles.
          lat: z.number().min(-85).max(85),
          lng: z.number().min(-180).max(180),
          heading: z.number().min(0).max(360).optional(),
          recorded_at: z.iso.datetime({ offset: true }).optional(),
        }),
        response: { 200: z.object({ ok: z.boolean() }) },
      },
    },
    async (req) => {
      if (currentUser(req).id !== req.params.id) throw forbidden('You can only report your own location');
      try {
        await locations.ping(req.params.id, req.body);
      } catch (err) {
        req.log.warn({ err }, 'ping lost');
        throw new AppError(503, 'LOCATION_STORE_DOWN', 'Could not store the location. Keep sending pings.');
      }
      return { ok: true };
    },
  );

  app.delete(
    '/api/riders/:id/location',
    {
      onRequest: guard('rider'),
      schema: {
        tags: ['riders'],
        summary: 'Go offline',
        security: [{ bearer: [] }],
        params: z.object({ id: z.string() }),
        response: { 200: z.object({ ok: z.boolean() }) },
      },
    },
    async (req) => {
      if (currentUser(req).id !== req.params.id) throw forbidden('You can only end your own shift');
      try {
        await locations.leave(req.params.id);
      } catch (err) {
        req.log.warn({ err }, 'could not end rider shift');
        throw new AppError(503, 'LOCATION_STORE_DOWN', 'Could not end your shift. Please retry.');
      }
      return { ok: true };
    },
  );
}
