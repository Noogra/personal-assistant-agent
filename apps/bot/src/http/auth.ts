// Bearer-token auth for the dashboard API. Single owner, single long random
// token (a Fly secret) — no sessions, no users. Comparison is timing-safe;
// hashing first normalizes the lengths so timingSafeEqual never throws.

import { createHash, timingSafeEqual } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';

export function bearerAuth(token: string | undefined): MiddlewareHandler {
  return async (c, next) => {
    if (!token) {
      return c.json(
        { error: 'not_configured', hint: 'Set the DASHBOARD_TOKEN secret to enable the dashboard API.' },
        503,
      );
    }
    const header = c.req.header('authorization') ?? '';
    const given = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    const a = createHash('sha256').update(given).digest();
    const b = createHash('sha256').update(token).digest();
    if (!given || !timingSafeEqual(a, b)) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    await next();
  };
}
