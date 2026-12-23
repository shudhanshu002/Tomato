import { decodeJwt, jwtVerify, SignJWT } from 'jose';
import type { Config } from '../../config.ts';

export const ROLES = ['customer', 'restaurant', 'rider', 'admin'] as const;
export type Role = (typeof ROLES)[number];
export interface User {
  id: string;
  role: Role;
}

const ISSUER = 'tomato';

export function createTokens(config: Config) {
  const key = crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(config.JWT_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
  const sign = async (sub: string, audience: string, claims: Record<string, string>, ttl: string) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(sub)
      .setIssuer(ISSUER)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime(ttl)
      .sign(await key);
  const verify = async (token: string, audience: string) =>
    jwtVerify(token, await key, {
      algorithms: ['HS256'],
      issuer: ISSUER,
      audience,
      requiredClaims: ['exp'],
    }).then(
      ({ payload }) => {
        const role = ROLES.find((value) => value === payload.role);
        if (!role || typeof payload.sub !== 'string' || !payload.sub.trim()) return null;
        return { user: { id: payload.sub, role }, order: payload.order, exp: payload.exp! };
      },
      () => null,
    );

  // Repeated rider polls share a verified identity within this app only.
  // Cache neither failures nor stream tickets. Every request still checks permissions and quotas.
  const riders = new Map<string, { user: User; until: number }>();
  function remember(token: string, user: User, exp: number) {
    if (user.role !== 'rider' || !user.id.trim() || token.length > 1024) return;
    const until = Math.min(exp * 1000, Date.now() + 60_000);
    if (until <= Date.now()) return;
    if (riders.size >= 4096) riders.delete(riders.keys().next().value!);
    riders.set(token, { user: { ...user }, until });
  }

  return {
    async signUser({ id, role }: User, ttl = '12h') {
      const token = await sign(id, 'api', { role }, ttl);
      // Only this exact token, just signed here, can populate the cache at issuance.
      // Tokens received from other replicas always go through jwtVerify on a miss.
      if (role === 'rider') remember(token, { id, role }, decodeJwt(token).exp!);
      return token;
    },
    async verifyUser(token: string): Promise<User | null> {
      const hit = riders.get(token);
      if (hit && hit.until > Date.now()) return { ...hit.user };
      if (hit) riders.delete(token);
      const claims = await verify(token, 'api');
      if (claims) remember(token, claims.user, claims.exp);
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
