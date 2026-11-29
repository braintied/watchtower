/**
 * OAuth 2.1 for the remote MCP endpoint: the pure parts.
 *
 * claude.ai, the desktop app, Cowork and the API connector reach MCP
 * servers from Anthropic's cloud, over public HTTPS, with this profile
 * (claude.com/docs/connectors/building/authentication):
 *  - a 401 with WWW-Authenticate: Bearer resource_metadata="…"
 *  - RFC 9728 protected-resource metadata, whose `resource` equals the
 *    URL the user entered, and whose first authorization server is used
 *  - RFC 8414 authorization-server metadata with PKCE S256 and "none"
 *    client auth; Client ID Metadata Documents preferred
 *    (client_id_metadata_document_supported), dynamic registration as
 *    the fallback
 *  - redirect to https://claude.ai/api/mcp/auth_callback, or an RFC 8252
 *    loopback redirect on any port (Claude Code)
 *  - refresh tokens rotated for public clients; invalid_grant when dead
 *
 * Self-hosted, single owner: a grant needs the owner's secret on the
 * consent page. Scopes: read (default) and write (record and correct
 * lessons, which are injected into agents' context).
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const SCOPES = ['watchtower:read', 'watchtower:write'] as const;
export type Scope = (typeof SCOPES)[number];

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 30 * 86400;
export const CODE_TTL_S = 600;
export const CONSENT_TTL_S = 900;

export interface OAuthConfig {
  /** Public origin, e.g. https://watchtower.example.com (no trailing slash). */
  publicUrl: string;
  /** The owner's secret, typed on the consent page. */
  ownerSecret: string;
  /** Hosts whose client ID metadata documents are fetched. */
  clientHosts: string[];
}

/** From the environment; null when remote OAuth is not configured. */
export function oauthConfig(env: NodeJS.ProcessEnv = process.env): OAuthConfig | null {
  const raw = (env.WATCHTOWER_PUBLIC_URL ?? '').trim();
  const secret = (env.WATCHTOWER_OAUTH_PASSWORD ?? env.WATCHTOWER_API_TOKEN ?? '').trim();
  if (raw === '' || secret === '') return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`WATCHTOWER_PUBLIC_URL is not a URL: ${raw}`);
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !local) throw new Error('WATCHTOWER_PUBLIC_URL must be https');
  if (/(^|\.)ora-watchtower\.fly\.dev$/i.test(u.hostname)) throw new Error('ora-watchtower.fly.dev is Braintied\'s host, not yours');
  if (secret.length < 16) throw new Error('the OAuth owner secret (WATCHTOWER_OAUTH_PASSWORD or WATCHTOWER_API_TOKEN) must be at least 16 characters');
  const clientHosts = (env.WATCHTOWER_OAUTH_CLIENT_HOSTS ?? 'claude.ai')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== '');
  return { publicUrl: `${u.origin}${u.pathname.replace(/\/+$/, '')}`, ownerSecret: secret, clientHosts };
}

export const resourceUrl = (c: OAuthConfig) => `${c.publicUrl}/mcp`;
export const resourceMetadataUrl = (c: OAuthConfig) => `${c.publicUrl}/.well-known/oauth-protected-resource/mcp`;

export function protectedResourceMetadata(c: OAuthConfig) {
  return {
    resource: resourceUrl(c),
    authorization_servers: [c.publicUrl],
    scopes_supported: [...SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'Watchtower',
  };
}

export function authorizationServerMetadata(c: OAuthConfig) {
  return {
    issuer: c.publicUrl,
    authorization_endpoint: `${c.publicUrl}/oauth/authorize`,
    token_endpoint: `${c.publicUrl}/oauth/token`,
    registration_endpoint: `${c.publicUrl}/oauth/register`,
    revocation_endpoint: `${c.publicUrl}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    client_id_metadata_document_supported: true,
    scopes_supported: [...SCOPES],
  };
}

export function wwwAuthenticate(c: OAuthConfig, error?: 'invalid_token' | 'insufficient_scope'): string {
  return `Bearer resource_metadata="${resourceMetadataUrl(c)}"${error !== undefined ? `, error="${error}"` : ''}`;
}

// ── Tokens ──────────────────────────────────────────────────────────────

export const newSecret = (prefix: string) => `${prefix}_${randomBytes(32).toString('base64url')}`;
export const hashSecret = (s: string) => createHash('sha256').update(s).digest('hex');

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** RFC 7636 S256. */
export function pkceOk(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  return safeEqual(createHash('sha256').update(verifier).digest('base64url'), challenge);
}

export function parseScope(raw: string | null | undefined): Scope[] {
  const asked = (raw ?? '').split(/\s+/).filter((s) => s !== '');
  const known = asked.filter((s): s is Scope => (SCOPES as readonly string[]).includes(s));
  return known.length === 0 ? ['watchtower:read'] : [...new Set<Scope>(['watchtower:read', ...known])];
}

// ── Clients and redirects ───────────────────────────────────────────────

export interface ClientInfo {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  kind: 'cimd' | 'dcr';
}

const isLoopback = (h: string) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]';

/** Is this an acceptable redirect target at all? https, or http loopback. */
export function redirectAllowed(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash !== '' || u.username !== '' || u.password !== '') return false;
  return u.protocol === 'https:' || (u.protocol === 'http:' && isLoopback(u.hostname));
}

/** Exact match, except loopback redirects match on any port (RFC 8252 §7.3). */
export function redirectMatches(registered: string[], asked: string): boolean {
  if (!redirectAllowed(asked)) return false;
  const a = new URL(asked);
  return registered.some((r) => {
    if (r === asked) return true;
    let u: URL;
    try {
      u = new URL(r);
    } catch {
      return false;
    }
    return u.protocol === 'http:' && isLoopback(u.hostname) && isLoopback(a.hostname) && a.protocol === 'http:' && u.hostname === a.hostname && u.pathname === a.pathname && u.search === a.search;
  });
}

/** May this client_id be fetched as a metadata document? */
export function cimdAllowed(clientId: string, hosts: string[]): boolean {
  let u: URL;
  try {
    u = new URL(clientId);
  } catch {
    return false;
  }
  return u.protocol === 'https:' && u.pathname !== '/' && u.port === '' && hosts.includes(u.hostname.toLowerCase());
}

/** Validate a fetched Client ID Metadata Document. */
export function parseClientMetadata(clientId: string, doc: unknown): ClientInfo {
  const d = (doc ?? {}) as Record<string, unknown>;
  if (d.client_id !== clientId) throw new Error('client_id in the metadata document does not match its URL');
  const uris = Array.isArray(d.redirect_uris) ? d.redirect_uris.filter((x): x is string => typeof x === 'string' && redirectAllowed(x)) : [];
  if (uris.length === 0) throw new Error('the metadata document lists no acceptable redirect_uris');
  const auth = d.token_endpoint_auth_method;
  if (auth !== undefined && auth !== 'none') throw new Error('only public clients (token_endpoint_auth_method "none") are supported');
  return { client_id: clientId, client_name: clean(d.client_name, new URL(clientId).hostname), redirect_uris: uris.slice(0, 20), kind: 'cimd' };
}

/** Validate a dynamic registration request (RFC 7591). */
export function parseRegistration(body: unknown): Omit<ClientInfo, 'client_id'> {
  const d = (body ?? {}) as Record<string, unknown>;
  const uris = Array.isArray(d.redirect_uris) ? d.redirect_uris.filter((x): x is string => typeof x === 'string') : [];
  if (uris.length === 0 || uris.length > 10 || !uris.every(redirectAllowed)) throw new Error('redirect_uris must be https or http loopback URLs');
  const auth = d.token_endpoint_auth_method;
  if (auth !== undefined && auth !== 'none') throw new Error('only public clients (token_endpoint_auth_method "none") are supported');
  return { client_name: clean(d.client_name, 'MCP client'), redirect_uris: uris, kind: 'dcr' };
}

function clean(v: unknown, fallback: string): string {
  const s = typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}<>"'`]/gu, '').trim().slice(0, 80) : '';
  return s === '' ? fallback : s;
}

// ── Signed consent requests ─────────────────────────────────────────────

export interface AuthRequest {
  client_id: string;
  client_name: string;
  redirect_uri: string;
  state: string | null;
  code_challenge: string;
  scope: Scope[];
  resource: string;
  exp: number;
}

const key = (c: OAuthConfig) => createHmac('sha256', c.ownerSecret).update('watchtower-oauth-consent-v1').digest();

export function signRequest(c: OAuthConfig, r: AuthRequest): string {
  const body = Buffer.from(JSON.stringify(r)).toString('base64url');
  return `${body}.${createHmac('sha256', key(c)).update(body).digest('base64url')}`;
}

export function verifyRequest(c: OAuthConfig, signed: string, now = Date.now()): AuthRequest | null {
  const [body, sig] = signed.split('.');
  if (body === undefined || sig === undefined) return null;
  if (!safeEqual(createHmac('sha256', key(c)).update(body).digest('base64url'), sig)) return null;
  try {
    const r = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as AuthRequest;
    return r.exp * 1000 > now ? r : null;
  } catch {
    return null;
  }
}

/** Where the code goes. Includes iss (RFC 9207). */
export function redirectWith(uri: string, params: Record<string, string | null>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== null) u.searchParams.set(k, v);
  return u.toString();
}

// ── Failed-secret throttle (in memory; one process) ─────────────────────

export class Throttle {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}
  blocked(k: string, now = Date.now()): boolean {
    const h = (this.hits.get(k) ?? []).filter((t) => now - t < this.windowMs);
    this.hits.set(k, h);
    return h.length >= this.max;
  }
  fail(k: string, now = Date.now()): void {
    this.hits.set(k, [...(this.hits.get(k) ?? []).filter((t) => now - t < this.windowMs), now]);
  }
}
