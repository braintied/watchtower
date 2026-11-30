/**
 * OAuth endpoints and the /mcp guard. See core.ts for the profile.
 *
 * Mounted only when WATCHTOWER_PUBLIC_URL is set (and an owner secret).
 * The consent form is the one browser-facing write: it accepts a POST
 * only from this server's own origin, needs the owner's secret, and is
 * throttled. It issues a code; it never writes lessons.
 */

import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { logger } from '../lib/logger.js';
import {
  authorizationServerMetadata,
  cimdAllowed,
  CONSENT_TTL_S,
  parseClientMetadata,
  parseRegistration,
  parseScope,
  pkceOk,
  protectedResourceMetadata,
  redirectMatches,
  redirectWith,
  resourceUrl,
  safeEqual,
  signRequest,
  Throttle,
  verifyRequest,
  wwwAuthenticate,
  type ClientInfo,
  type OAuthConfig,
  type Scope,
} from './core.js';
import * as store from './store.js';
import { randomUUID } from 'node:crypto';
import { OWNER, withIdentity } from '../lib/identity.js';

const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };
const PAGE_HEADERS = {
  ...NO_STORE,
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};
const CIMD_MAX_AGE_MS = 24 * 3600 * 1000;

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

async function fetchClientMetadata(clientId: string): Promise<ClientInfo> {
  const res = await fetch(clientId, { redirect: 'error', signal: AbortSignal.timeout(5000), headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`fetching the client metadata document failed: ${res.status}`);
  const text = await res.text();
  if (text.length > 64 * 1024) throw new Error('the client metadata document is too large');
  return parseClientMetadata(clientId, JSON.parse(text));
}

export async function resolveClient(cfg: OAuthConfig, clientId: string, fetcher = fetchClientMetadata): Promise<ClientInfo> {
  const known = await store.getClient(clientId);
  if (/^https:\/\//.test(clientId)) {
    if (!cimdAllowed(clientId, cfg.clientHosts)) throw new Error(`client ${clientId} is not on WATCHTOWER_OAUTH_CLIENT_HOSTS`);
    if (known !== null && known.kind === 'cimd' && Date.now() - Date.parse(known.fetched_at) < CIMD_MAX_AGE_MS) return known;
    const fresh = await fetcher(clientId);
    await store.saveClient(fresh);
    return fresh;
  }
  if (known === null || known.kind !== 'dcr') throw new Error('unknown client_id');
  return known;
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#1b1b1b;background:#fafaf7}h1{font-size:1.3rem}code{background:#eee;padding:0 .25rem;border-radius:3px}.box{border:1px solid #ccc;border-radius:8px;padding:1rem;background:#fff}label{display:block;margin:.75rem 0}input[type=password]{width:100%;padding:.5rem;font:inherit}button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}.warn{color:#8a3b00}@media (prefers-color-scheme:dark){body{background:#151515;color:#eee}.box{background:#1f1f1f;border-color:#444}code{background:#333}.warn{color:#ffb070}}</style></head><body>${body}</body></html>`;
}

function errorPage(c: Context, message: string, status: 400 | 403 | 429 = 400) {
  return c.html(page('Watchtower: cannot connect', `<h1>Cannot connect</h1><p>${esc(message)}</p>`), status, PAGE_HEADERS);
}

function tokenError(c: Context, error: string, description: string, status: 400 | 401 = 400) {
  return c.json({ error, error_description: description }, status, NO_STORE);
}

async function form(c: Context): Promise<Record<string, string>> {
  const type = c.req.header('content-type') ?? '';
  if (type.includes('application/json')) {
    const j = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(j).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
  }
  const p = new URLSearchParams(await c.req.text());
  return Object.fromEntries(p.entries());
}

export function oauthRoutes(cfg: OAuthConfig, opts: { fetcher?: typeof fetchClientMetadata } = {}): Hono {
  const app = new Hono();
  const perIp = new Throttle(5, 15 * 60_000);
  const global = new Throttle(30, 60 * 60_000);
  const origin = new URL(cfg.publicUrl).origin;

  const prm = (c: Context) => c.json(protectedResourceMetadata(cfg), 200, { 'Cache-Control': 'max-age=300' });
  app.get('/.well-known/oauth-protected-resource', prm);
  app.get('/.well-known/oauth-protected-resource/mcp', prm);
  app.get('/.well-known/oauth-authorization-server', (c) => c.json(authorizationServerMetadata(cfg), 200, { 'Cache-Control': 'max-age=300' }));

  app.post('/oauth/register', async (c) => {
    try {
      const reg = parseRegistration(await c.req.json());
      const client: ClientInfo = { ...reg, client_id: `wt-${randomUUID()}` };
      await store.saveClient(client);
      return c.json({ client_id: client.client_id, client_name: client.client_name, redirect_uris: client.redirect_uris, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }, 201, NO_STORE);
    } catch (e) {
      return c.json({ error: 'invalid_client_metadata', error_description: (e as Error).message }, 400, NO_STORE);
    }
  });

  app.get('/oauth/authorize', async (c) => {
    const q = (k: string) => c.req.query(k) ?? null;
    const clientId = q('client_id');
    const redirectUri = q('redirect_uri');
    if (clientId === null || redirectUri === null) return errorPage(c, 'client_id and redirect_uri are required.');
    let client: ClientInfo;
    try {
      client = await resolveClient(cfg, clientId, opts.fetcher);
    } catch (e) {
      return errorPage(c, (e as Error).message);
    }
    // Never redirect to an unregistered URI, not even with an error.
    if (!redirectMatches(client.redirect_uris, redirectUri)) return errorPage(c, 'redirect_uri is not registered for this client.');
    const state = q('state');
    const fail = (error: string, d: string) => c.redirect(redirectWith(redirectUri, { error, error_description: d, state, iss: cfg.publicUrl }), 302);
    if (q('response_type') !== 'code') return fail('unsupported_response_type', 'response_type must be code');
    const challenge = q('code_challenge');
    if (challenge === null || q('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return fail('invalid_request', 'PKCE with S256 is required');
    const resource = q('resource') ?? resourceUrl(cfg);
    if (resource.replace(/\/+$/, '') !== resourceUrl(cfg)) return fail('invalid_target', `resource must be ${resourceUrl(cfg)}`);
    // A client that names no scope leaves the choice to the owner.
    const scope: Scope[] = (q('scope') ?? '').trim() === '' ? ['watchtower:read', 'watchtower:write'] : parseScope(q('scope'));
    const signed = signRequest(cfg, { client_id: client.client_id, client_name: client.client_name, redirect_uri: redirectUri, state, code_challenge: challenge, scope, resource: resourceUrl(cfg), exp: Math.floor(Date.now() / 1000) + CONSENT_TTL_S });
    const dest = new URL(redirectUri);
    const body = `<h1>Connect ${esc(client.client_name)} to Watchtower?</h1>
<div class="box">
<p><strong>${esc(client.client_name)}</strong> (<code>${esc(new URL(client.client_id.startsWith('https://') ? client.client_id : redirectUri).host)}</code>) is asking to use this Watchtower's MCP tools. You will be returned to <code>${esc(dest.host)}</code>.</p>
<p>It will be able to <strong>read</strong> your recorded sessions, lessons and turns through MCP.</p>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="request" value="${esc(signed)}">
<label><input type="checkbox" name="write" value="1"${scope.includes('watchtower:write') ? '' : ' disabled'}> Also let it <strong>record and correct lessons</strong>${scope.includes('watchtower:write') ? '' : ' (the app asked for read-only access)'}</label>
<p class="warn">Lessons are put into your agents' context. Allow writing only for a client you trust.</p>
<label>Owner secret (<code>WATCHTOWER_OAUTH_PASSWORD</code>, or <code>WATCHTOWER_API_TOKEN</code>)<input type="password" name="secret" autocomplete="current-password" required></label>
<button type="submit" name="decision" value="approve">Allow</button><button type="submit" name="decision" value="deny" formnovalidate>Deny</button>
</form></div>
<p>If you did not start this, deny it.</p>`;
    return c.html(page('Watchtower: connect', body), 200, PAGE_HEADERS);
  });

  app.post('/oauth/authorize', async (c) => {
    // The consent form posts from this origin only.
    const o = c.req.header('origin');
    if (o !== undefined && o !== '' && o !== origin) return errorPage(c, 'This form only accepts requests from its own page.', 403);
    const f = await form(c);
    const req = verifyRequest(cfg, f.request ?? '');
    if (req === null) return errorPage(c, 'This request expired or was altered. Start again from the app.');
    if (f.decision !== 'approve') return c.redirect(redirectWith(req.redirect_uri, { error: 'access_denied', error_description: 'the owner denied access', state: req.state, iss: cfg.publicUrl }), 302);
    const ip = (c.req.header('x-forwarded-for') ?? '').split(',')[0]?.trim() || 'direct';
    if (perIp.blocked(ip) || global.blocked('all')) return errorPage(c, 'Too many wrong secrets. Try again later.', 429);
    if (!safeEqual(f.secret ?? '', cfg.ownerSecret)) {
      perIp.fail(ip);
      global.fail('all');
      logger.warn({ client: req.client_id }, '[Watchtower/OAuth] wrong owner secret');
      return errorPage(c, 'Wrong secret.', 403);
    }
    const scope: Scope[] = f.write === '1' && req.scope.includes('watchtower:write') ? ['watchtower:read', 'watchtower:write'] : ['watchtower:read'];
    const code = await store.createGrantAndCode({ client_id: req.client_id, client_name: req.client_name, redirect_uri: req.redirect_uri, scope, code_challenge: req.code_challenge, resource: req.resource });
    logger.info({ client: req.client_id, scope }, '[Watchtower/OAuth] grant approved');
    return c.redirect(redirectWith(req.redirect_uri, { code, state: req.state, iss: cfg.publicUrl }), 302);
  });

  app.post('/oauth/token', async (c) => {
    const f = await form(c);
    if (f.grant_type === 'authorization_code') {
      if (!f.code || !f.code_verifier || !f.redirect_uri) return tokenError(c, 'invalid_request', 'code, code_verifier and redirect_uri are required');
      const row = await store.takeCode(f.code);
      if (row === null) return tokenError(c, 'invalid_grant', 'unknown code');
      if (row.used_at !== null) {
        await store.revokeGrant(row.grant_id);
        return tokenError(c, 'invalid_grant', 'code already used; the grant has been revoked');
      }
      if (Date.parse(row.expires_at) < Date.now()) return tokenError(c, 'invalid_grant', 'code expired');
      if (f.client_id !== undefined && f.client_id !== row.client_id) return tokenError(c, 'invalid_grant', 'client_id does not match');
      if (f.redirect_uri !== row.redirect_uri) return tokenError(c, 'invalid_grant', 'redirect_uri does not match');
      if (!pkceOk(f.code_verifier, row.code_challenge)) return tokenError(c, 'invalid_grant', 'PKCE verification failed');
      if (f.resource !== undefined && f.resource.replace(/\/+$/, '') !== row.resource) return tokenError(c, 'invalid_target', 'resource does not match');
      const t = await store.issueTokens(row.grant_id);
      const grant = (await store.findToken(t.access_token))!.grant;
      return c.json({ ...t, token_type: 'Bearer', scope: grant.scope.join(' ') }, 200, NO_STORE);
    }
    if (f.grant_type === 'refresh_token') {
      if (!f.refresh_token) return tokenError(c, 'invalid_request', 'refresh_token is required');
      const row = await store.findToken(f.refresh_token);
      if (row === null || row.kind !== 'refresh') return tokenError(c, 'invalid_grant', 'unknown refresh token');
      if (row.grant.revoked_at !== null) return tokenError(c, 'invalid_grant', 'grant revoked');
      if (row.used_at !== null) {
        await store.revokeGrant(row.grant_id);
        return tokenError(c, 'invalid_grant', 'refresh token reused; the grant has been revoked');
      }
      if (Date.parse(row.expires_at) < Date.now()) return tokenError(c, 'invalid_grant', 'refresh token expired');
      if (f.client_id !== undefined && f.client_id !== row.grant.client_id) return tokenError(c, 'invalid_grant', 'client_id does not match');
      if (!(await store.markRefreshUsed(f.refresh_token))) {
        await store.revokeGrant(row.grant_id);
        return tokenError(c, 'invalid_grant', 'refresh token reused; the grant has been revoked');
      }
      const t = await store.issueTokens(row.grant_id);
      return c.json({ ...t, token_type: 'Bearer', scope: row.grant.scope.join(' ') }, 200, NO_STORE);
    }
    return tokenError(c, 'unsupported_grant_type', 'authorization_code or refresh_token');
  });

  app.post('/oauth/revoke', async (c) => {
    const f = await form(c);
    if (f.token) {
      const row = await store.findToken(f.token);
      if (row !== null) await store.revokeGrant(row.grant_id);
    }
    return c.body(null, 200, NO_STORE);
  });

  return app;
}

export type McpAccess = 'full' | 'read' | 'write';

/**
 * Who may call /mcp, and with which tools:
 *  - the static WATCHTOWER_API_TOKEN: everything (hooks, local clients)
 *  - an OAuth access token: its grant's scope (read, or read and write)
 *  - no token configured at all: everything (localhost default)
 *  - WATCHTOWER_MCP_AUTHLESS=read and no Authorization header: read-only
 */
export function mcpGuard(opts: { token: string | undefined; oauth: OAuthConfig | null; authless: 'read' | 'off'; lookup?: (t: string) => Promise<{ id: string; name: string } | null> }): MiddlewareHandler {
  const lastTouch = new Map<string, number>();
  return async (c, next) => {
    const header = c.req.header('authorization') ?? '';
    const m = /^Bearer\s+(.+)$/i.exec(header);
    const bearer = m?.[1]?.trim() ?? '';
    const deny = (error?: 'invalid_token') =>
      c.json({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': opts.oauth !== null ? wwwAuthenticate(opts.oauth, error) : 'Bearer realm="watchtower"' });
    const noToken = opts.token === undefined || opts.token === '';
    if (bearer !== '' && !noToken && safeEqual(bearer, opts.token!)) {
      c.set('mcpAccess' as never, 'full' as never);
      return withIdentity(OWNER, () => next());
    }
    if (bearer.startsWith('wtm_') && opts.lookup !== undefined) {
      const m = await opts.lookup(bearer).catch(() => null);
      if (m === null) return deny('invalid_token');
      c.set('mcpAccess' as never, 'full' as never);
      return withIdentity({ kind: 'member', member_id: m.id, name: m.name }, () => next());
    }
    if (bearer !== '' && opts.oauth !== null && bearer.startsWith('wta_')) {
      const row = await store.findToken(bearer).catch(() => null);
      if (row === null || row.kind !== 'access' || row.grant.revoked_at !== null || Date.parse(row.expires_at) < Date.now()) return deny('invalid_token');
      const t = lastTouch.get(row.grant_id) ?? 0;
      if (Date.now() - t > 5 * 60_000) {
        lastTouch.set(row.grant_id, Date.now());
        void store.touchGrant(row.grant_id).catch(() => undefined);
      }
      c.set('mcpAccess' as never, (row.grant.scope.includes('watchtower:write') ? 'write' : 'read') as never);
      // A grant is the owner's approval, so it acts as the owner.
      return withIdentity(OWNER, () => next());
    }
    if (bearer === '' && noToken && opts.oauth === null) {
      c.set('mcpAccess' as never, 'full' as never);
      return withIdentity(OWNER, () => next());
    }
    if (header === '' && opts.authless === 'read') {
      c.set('mcpAccess' as never, 'read' as never);
      // Anonymous owns no sessions: in team mode it reads shared lessons, never anyone's history.
      return withIdentity({ kind: 'member', member_id: 'anonymous', name: 'anonymous' }, () => next());
    }
    return deny(bearer !== '' ? 'invalid_token' : undefined);
  };
}
