import { jwtVerify, SignJWT } from 'jose';
import type { Config } from '../../config.ts';

export const ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type Role = (typeof ROLES)[number];
export interface User {
  id: string;
  role: Role;
}

const ISSUER = 'tomato';

export function createTokens(config: Config) {
  const key = new TextEncoder().encode(config.JWT_SECRET);
  const sign = (sub: string, audience: string, claims: Record<string, string>, ttl: string) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(sub)
      .setIssuer(ISSUER)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime(ttl)
      .sign(key);
  const verify = (token: string, audience: string) =>
    jwtVerify(token, key, { algorithms: ['HS256'], issuer: ISSUER, audience, requiredClaims: ['exp'] }).then(
      ({ payload }) => {
        const role = ROLES.find((value) => value === payload.role);
        if (!role || typeof payload.sub !== 'string' || !payload.sub.trim()) return null;
        return { user: { id: payload.sub, role }, order: payload.order };
      },
      () => null,
    );

  return {
    signUser: (user: User, ttl = '12h') => sign(user.id, 'api', { role: user.role }, ttl),
    async verifyUser(token: string): Promise<User | null> {
      const claims = await verify(token, 'api');
      return claims?.user ?? null;
    },
    // A browser EventSource cannot send headers. This opens one order's stream for one minute and nothing else.
    signTrackTicket: (user: User, orderId: string) =>
      sign(user.id, 'track', { role: user.role, order: orderId }, '60s'),
    async verifyTrackTicket(ticket: string, orderId: string): Promise<User | null> {
      const claims = await verify(ticket, 'track');
      return claims?.order === orderId ? claims.user : null;
    },
  };
}

export type Tokens = ReturnType<typeof createTokens>;
