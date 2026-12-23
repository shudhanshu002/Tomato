import { createHmac, timingSafeEqual } from 'node:crypto';

const TOLERANCE_S = 300;

export type Verdict = 'ok' | 'malformed' | 'mismatch' | 'stale';

const hmac = (secret: string, t: string, body: Buffer | string) =>
  createHmac('sha256', secret).update(`${t}.`).update(body).digest();

export function sign(secret: string, body: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${hmac(secret, String(t), body).toString('hex')}`;
}

export function verify(
  secret: string,
  header: string | undefined,
  body: Buffer,
  nowMs = Date.now(),
): Verdict {
  let t: string | undefined;
  const given: string[] = [];
  for (const part of (header ?? '').split(',')) {
    const field = part.trim();
    if (/^t=\d{1,12}$/.test(field) && t === undefined) t = field.slice(2);
    else if (/^v1=[0-9a-fA-F]{64}$/.test(field)) given.push(field.slice(3));
    else return 'malformed';
  }
  if (!t || !given.length) return 'malformed';

  const expected = hmac(secret, t, body);
  // More than one v1 is how providers roll a secret: either may match.
  if (!given.some((v) => timingSafeEqual(Buffer.from(v, 'hex'), expected))) return 'mismatch';
  // Checked last, so a "stale" answer is only ever given to someone who holds the secret.
  return Math.abs(nowMs / 1000 - Number(t)) > TOLERANCE_S ? 'stale' : 'ok';
}
