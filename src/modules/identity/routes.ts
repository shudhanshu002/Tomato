import { z } from 'zod';
import type { Config } from '../../config.ts';
import type { App } from '../../platform/http.ts';
import type { RateLimiter } from '../../platform/rate-limit.ts';
import { point } from '../../platform/schemas.ts';
import type { Identity } from './service.ts';
import { ROLES, type Tokens } from './tokens.ts';

const session = z.object({ id: z.string(), role: z.enum(ROLES), token: z.string() });

const common = {
  name: z.string().trim().min(1).max(120),
  email: z.email().max(254),
  password: z.string().min(8).max(200),
};

// There is no admin option here on purpose. The first admin comes from the environment.
const registration = z.discriminatedUnion('role', [
  z.object({ role: z.literal('customer'), ...common }),
  z.object({ role: z.literal('rider'), ...common, capacity: z.int().min(1).max(10).default(2) }),
  z.object({ role: z.literal('restaurant'), ...common, location: point }),
]);

const count = z.int().min(0).max(1000).default(0);
const actor = z.object({ id: z.string(), token: z.string() });

export function identityRoutes(
  app: App,
  identity: Identity,
  tokens: Tokens,
  limiter: RateLimiter,
  config: Config,
) {
  app.post(
    '/api/auth/register',
    {
      schema: {
        tags: ['auth'],
        summary: 'Create an account',
        body: registration,
        response: { 201: session },
      },
      onRequest: (req, reply) => limiter.check(reply, 'register', req.ip),
    },
    async (req, reply) => {
      const user = await identity.createAccount(req.body);
      return reply.code(201).send({ ...user, token: await tokens.signUser(user) });
    },
  );

  app.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['auth'],
        summary: 'Exchange an email and password for a token',
        body: z.object({ email: z.string().max(254), password: z.string().max(200) }),
        response: { 200: session },
      },
      preHandler: async (req, reply) => {
        const email = req.body.email.toLowerCase();
        await limiter.check(reply, 'login', `${req.ip}:${email}`);
        // The second limit holds even when every guess comes from a new address.
        await limiter.check(reply, 'account', email);
      },
    },
    async (req) => {
      const user = await identity.login(req.body.email, req.body.password);
      return { ...user, token: await tokens.signUser(user) };
    },
  );

  if (!config.EVAL_ENABLED) return;
  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['eval'],
        summary: 'Create test riders, restaurants and customers with tokens',
        description:
          'Only exists when EVAL_ENABLED is on. Riders come online with their first location ping.',
        body: z.object({
          riders: count,
          restaurants: count,
          customers: count,
          near: point,
          rider_capacity: z.int().min(1).max(100).default(2),
        }),
        response: {
          200: z.object({
            riders: z.array(actor.extend({ capacity: z.number() })),
            restaurants: z.array(actor),
            customers: z.array(actor),
          }),
        },
      },
    },
    (req) => identity.createActors(req.body),
  );
}
