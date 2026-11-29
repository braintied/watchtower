/**
 * Optional bearer token for everything but /health and /api/inngest.
 *
 * Off by default, because the default server is on localhost and talks
 * only to your own hooks. Set WATCHTOWER_API_TOKEN the moment the server
 * is reachable from anywhere else: with the brain, the API now reads
 * your transcripts back out, not only writes them.
 *
 * Hooks and the MCP client send the same variable as
 * `Authorization: Bearer <token>`.
 */

import { timingSafeEqual } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function bearerAuth(token: string | undefined): MiddlewareHandler {
  return async (c, next) => {
    if (token === undefined || token === '') return next();
    const header = c.req.header('authorization') ?? '';
    const m = /^Bearer\s+(.+)$/i.exec(header);
    if (m === null || !safeEqual(m[1]?.trim() ?? '', token)) {
      return c.json({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer realm="watchtower"' });
    }
    return next();
  };
}

/**
 * Refuse browser-originated requests.
 *
 * Hooks, adapters, curl and MCP clients send no Origin header. A web page
 * does, and without this a page you visit could POST a fake session to
 * localhost:5003 and plant a "lesson" that the next agent would read as
 * context. Requests with an Origin are allowed only from localhost or
 * from WATCHTOWER_ALLOWED_ORIGINS (comma-separated, e.g.
 * "https://board.example.com").
 */
export function rejectCrossOrigin(extra: string | undefined): MiddlewareHandler {
  const allowed = new Set(
    (extra ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s !== ''),
  );
  return async (c, next) => {
    const origin = c.req.header('origin');
    if (origin === undefined || origin === '') return next();
    let host = '';
    try {
      host = new URL(origin).hostname.toLowerCase();
    } catch {
      return c.json({ error: 'bad origin' }, 403);
    }
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1' || allowed.has(origin.toLowerCase())) {
      return next();
    }
    return c.json({ error: 'cross-origin requests are refused' }, 403);
  };
}
