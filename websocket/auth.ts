import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env';

/**
 * Anonymous identity tokens.
 *
 * The server issues a user id plus an HMAC signed token. A socket must present
 * that token in its handshake, which stops one client from impersonating
 * another user id and lets a reconnecting client reclaim its own session.
 */

export interface TokenPayload {
  userId: string;
  issuedAt: number;
}

const sign = (data: string, secret: string) => createHmac('sha256', secret).update(data).digest('base64url');

export function newUserId(): string {
  return randomUUID();
}

export function issueToken(userId: string, now = Date.now(), secret = env.SESSION_SECRET): string {
  const issuedAt = now;
  const data = `${userId}.${issuedAt}`;
  return `${data}.${sign(data, secret)}`;
}

export function verifyToken(
  token: string,
  now = Date.now(),
  secret = env.SESSION_SECRET,
  ttlSeconds = env.SESSION_TTL_SECONDS,
): TokenPayload | null {
  if (typeof token !== 'string' || token.length > 512) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [userId, issuedAtRaw, signature] = parts;
  if (!userId || !issuedAtRaw || !signature) return null;

  const expected = sign(`${userId}.${issuedAtRaw}`, secret);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  const issuedAt = Number(issuedAtRaw);
  if (!Number.isFinite(issuedAt)) return null;
  if (now - issuedAt > ttlSeconds * 1000) return null;

  return { userId, issuedAt };
}
