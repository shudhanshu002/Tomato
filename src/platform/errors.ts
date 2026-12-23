import type { FastifyError, FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { z } from 'zod';

export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, code: string, message: string, details: unknown = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const forbidden = (message = 'You are not allowed to do this') =>
  new AppError(403, 'FORBIDDEN', message);
export const conflict = (code: string, message: string, details: unknown = null) =>
  new AppError(409, code, message, details);

export const errorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown(),
    request_id: z.string(),
  }),
});

export function registerErrorHandling(app: FastifyInstance) {
  const body = (id: string, code: string, message: string, details: unknown = null) => ({
    error: { code, message, details, request_id: id },
  });

  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send(body(req.id, 'NOT_FOUND', `No route for ${req.method} ${req.url.split('?')[0]}`)),
  );

  app.setErrorHandler<FastifyError | AppError>((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.status).send(body(req.id, err.code, err.message, err.details));
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      const details = err.validation.map((v) => ({
        field: v.instancePath.replace(/^\//, '').replaceAll('/', '.') || null,
        message: v.message,
      }));
      return reply.code(400).send(body(req.id, 'VALIDATION_FAILED', 'The request is not valid', details));
    }
    const status = 'statusCode' in err ? (err.statusCode ?? 500) : 500;
    if (status < 500) {
      const code = status === 413 ? 'BODY_TOO_LARGE' : 'BAD_REQUEST';
      return reply.code(status).send(body(req.id, code, err.message));
    }
    // The caller gets a request id, the log gets the real reason.
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send(body(req.id, 'INTERNAL', 'Something went wrong on our side'));
  });
}
