import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  LogController,
  type RawServerDefault,
} from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { Config } from '../config.ts';
import { AppError, errorBody, registerErrorHandling } from './errors.ts';
import { newId } from './ids.ts';

export type App = FastifyInstance<
  RawServerDefault,
  IncomingMessage,
  ServerResponse,
  FastifyBaseLogger,
  ZodTypeProvider
>;

const hideTicket = (url = '') => url.replace(/([?&](?:ticket|token)=)[^&]+/g, '$1hidden');

export async function createHttp(config: Config): Promise<App> {
  const app = Fastify({
    bodyLimit: 100 * 1024,
    trustProxy: (_address, hop) => hop < config.TRUST_PROXY_HOPS,
    genReqId: () => newId('req'),
    // Fastify logs two lines per request by default. At one ping per rider every 5 s that is mostly noise.
    logController: new LogController({ disableRequestLogging: true }),
    logger: {
      level: config.NODE_ENV === 'test' ? 'silent' : config.LOG_LEVEL,
      redact: ['req.headers.authorization'],
    },
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandling(app);

  // Many clients send "Content-Type: application/json" on a POST that has no body, such as accepting an offer.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (body === '') return done(null, undefined);
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(new AppError(400, 'INVALID_JSON', 'The body is not valid JSON'));
    }
  });

  app.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });
  app.addHook('onResponse', async (req, reply) => {
    const entry = {
      request_id: req.id,
      method: req.method,
      url: hideTicket(req.url),
      status: reply.statusCode,
      ms: Math.round(reply.elapsedTime * 10) / 10,
      user: req.user?.id,
    };
    // Pings and the offer list are polled by every rider. At normal log level they would drown the rest.
    const routine = reply.statusCode < 400 && /\/(location|offers)$/.test(req.routeOptions.url ?? '');
    req.log[routine ? 'debug' : 'info'](entry, 'request');
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        connectSrc: ["'self'", 'https://tiles.openfreemap.org'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https://tiles.openfreemap.org'],
        workerSrc: ["'self'", 'blob:'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        upgradeInsecureRequests: null,
      },
    },
  });
  const origins = config.CORS_ORIGINS.split(',').filter(Boolean);
  await app.register(cors, { origin: origins.length ? origins : false });

  // Every route can fail in the same few ways, so the docs learn about it here, once.
  app.addHook('onRoute', (route) => {
    if (!route.schema || route.schema.hide) return;
    const response = (route.schema.response ?? {}) as Record<string, unknown>;
    route.schema.response = { ...response, '4xx': errorBody.describe('What went wrong') };
  });
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato dispatch API',
        version: '1.0.0',
        description:
          'Orders, payments, rider dispatch and live tracking. Amounts are in rupees with at most two decimals. ' +
          'Every error has the shape `{"error": {"code", "message", "details", "request_id"}}`.',
      },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, {
    routePrefix: '/docs',
    theme: { title: 'Tomato API' },
    logo: {
      type: 'image/svg+xml',
      content: await readFile(new URL('../../web/icon.svg', import.meta.url)),
      href: '/docs',
      target: '_self',
    },
  });
  return app;
}
