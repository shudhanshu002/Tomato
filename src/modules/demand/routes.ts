import { z } from 'zod';
import { currentUser, type Guard } from '../../platform/auth.ts';
import { forbidden } from '../../platform/errors.ts';
import type { App } from '../../platform/http.ts';
import { point } from '../../platform/schemas.ts';
import type { Demand } from './service.ts';

const hotspot = point.extend({
  waiting: z.number().describe('Ready and still without a rider'),
  cooking: z.number().describe('Due from the kitchen within ten minutes'),
  free_slots: z.number().describe('Room on riders already nearby'),
  short: z.number().describe('Orders the riders already there cannot cover'),
});

export function demandRoutes(app: App, demand: Demand, guard: Guard) {
  const security = [{ bearer: [] }];

  app.get(
    '/api/ops/hotspots',
    {
      onRequest: guard('admin'),
      schema: {
        tags: ['ops'],
        summary: 'Where riders are short now or will be in ten minutes',
        description: 'One entry for each square of about 1.1 km with uncollected food, the shortest first.',
        security,
        response: { 200: z.object({ hotspots: z.array(hotspot) }) },
      },
    },
    async () => ({ hotspots: await demand.hotspots() }),
  );

  app.get(
    '/api/riders/:id/suggestion',
    {
      onRequest: guard('rider'),
      schema: {
        tags: ['riders'],
        summary: 'A better place to wait for the next order',
        description:
          'Null when you already have work, are offline, or are best where you are. A place is held for you for two minutes, so riders spread out.',
        security,
        params: z.object({ id: z.string() }),
        response: {
          200: z.object({ suggestion: hotspot.extend({ distance_m: z.number() }).nullable() }),
        },
      },
    },
    async (req) => {
      if (currentUser(req).id !== req.params.id) throw forbidden('This is not your account');
      return { suggestion: await demand.suggest(req.params.id) };
    },
  );
}
