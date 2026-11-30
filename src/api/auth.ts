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
import { currentIdentity, OWNER, withIdentity, type Identity } from '../lib/identity.js';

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

/**
 * Bearer auth that also says who is calling (team scopes).
 *
 *  - WATCHTOWER_API_TOKEN: the owner.
 *  - a member token (wtm_…, from `watchtower members add`): that member.
 *  - no token configured and none sent: the owner (localhost default).
 *
 * The rest of the request runs with that identity (src/lib/identity.ts).
 */
/** Who a bearer token belongs to: an identity, or null when it is refused. */
export async function resolveIdentity(bearer: string, token: string | undefined, lookup: (t: string) => Promise<{ id: string; name: string } | null>): Promise<Identity | null> {
  const noToken = token === undefined || token === '';
  if (bearer !== '' && !noToken && safeEqual(bearer, token)) return OWNER;
  if (bearer.startsWith('wtm_')) {
    const m = await lookup(bearer).catch(() => null);
    if (m !== null) return { kind: 'member', member_id: m.id, name: m.name };
  }
  if (bearer === '' && noToken) return OWNER;
  return null;
}

export function identityAuth(token: string | undefined, lookup: (t: string) => Promise<{ id: string; name: string } | null>): MiddlewareHandler {
  return async (c, next) => {
    const bearer = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]?.trim() ?? '';
    const id = await resolveIdentity(bearer, token, lookup);
    if (id === null) return c.json({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer realm="watchtower"' });
    return withIdentity(id, () => next());
  };
}

/** Only the owner may do this (approve lessons, manage members, change gating). */
export const requireOwner: MiddlewareHandler = async (c, next) => {
  const id = currentIdentity();
  if (id !== null && id.kind !== 'owner') return c.json({ error: 'only the owner (WATCHTOWER_API_TOKEN) can do this' }, 403);
  return next();
};
