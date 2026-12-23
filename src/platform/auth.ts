import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Role, Tokens, User } from '../modules/identity/tokens.ts';
import { AppError, forbidden } from './errors.ts';
import type { RateLimiter } from './rate-limit.ts';

declare module 'fastify' {
  interface FastifyRequest {
    user: User | null;
  }
}

export const unauthorized = () => new AppError(401, 'UNAUTHORIZED', 'A valid bearer token is required');

export const bearer = (req: FastifyRequest) => /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];

export function createGuard(tokens: Tokens, limiter: RateLimiter) {
  /** Runs before the body is parsed, so an anonymous caller learns nothing from validation errors. */
  return (...roles: Role[]) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const token = bearer(req);
      req.user = token ? await tokens.verifyUser(token) : null;
      if (!req.user) throw unauthorized();
      if (roles.length && !roles.includes(req.user.role)) {
        throw forbidden(`This needs the role ${roles.join(' or ')}`);
      }
      // Ending a shift must still work after a burst of location updates.
      const ping = req.method === 'POST' && req.routeOptions.url?.endsWith('/location');
      await limiter.check(reply, ping ? 'ping' : 'api', req.user.id);
    };
}

export type Guard = ReturnType<typeof createGuard>;

export function currentUser(req: FastifyRequest): User {
  if (!req.user) throw unauthorized();
  return req.user;
}
