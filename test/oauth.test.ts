import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import {
  authorizationServerMetadata,
  cimdAllowed,
  oauthConfig,
  parseClientMetadata,
  parseRegistration,
  parseScope,
  pkceOk,
  protectedResourceMetadata,
  redirectAllowed,
  redirectMatches,
  signRequest,
  Throttle,
  verifyRequest,
  wwwAuthenticate,
} from '../src/oauth/core.js';
import { mcpGuard } from '../src/oauth/routes.js';

const env = { WATCHTOWER_PUBLIC_URL: 'https://wt.example.com/', WATCHTOWER_API_TOKEN: 'a-long-owner-secret-123' };
const cfg = oauthConfig(env)!;

test('config: https only, never Braintied host, secret length, off without a URL', () => {
  assert.equal(cfg.publicUrl, 'https://wt.example.com');
  assert.deepEqual(cfg.clientHosts, ['claude.ai']);
  assert.equal(oauthConfig({ WATCHTOWER_API_TOKEN: 'x'.repeat(20) }), null);
  assert.throws(() => oauthConfig({ ...env, WATCHTOWER_PUBLIC_URL: 'http://wt.example.com' }), /https/);
  assert.throws(() => oauthConfig({ ...env, WATCHTOWER_PUBLIC_URL: 'https://ora-watchtower.fly.dev' }), /Braintied/);
  assert.throws(() => oauthConfig({ ...env, WATCHTOWER_API_TOKEN: 'short' }), /16/);
  assert.equal(oauthConfig({ ...env, WATCHTOWER_OAUTH_PASSWORD: 'a-different-secret-456' })!.ownerSecret, 'a-different-secret-456');
});

test('metadata matches what Claude requires', () => {
  const prm = protectedResourceMetadata(cfg);
  assert.equal(prm.resource, 'https://wt.example.com/mcp');
  assert.deepEqual(prm.authorization_servers, ['https://wt.example.com']);
  const as = authorizationServerMetadata(cfg);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.ok(as.token_endpoint_auth_methods_supported.includes('none'));
  assert.equal(as.client_id_metadata_document_supported, true);
  assert.ok(as.registration_endpoint.endsWith('/oauth/register'));
  assert.equal(wwwAuthenticate(cfg), 'Bearer resource_metadata="https://wt.example.com/.well-known/oauth-protected-resource/mcp"');
});

test('PKCE S256', () => {
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  assert.equal(pkceOk(verifier, challenge), true);
  assert.equal(pkceOk(`${verifier}x`, challenge), false);
  assert.equal(pkceOk('short', challenge), false);
});

test('redirects: https or loopback; loopback matches any port; nothing else is fuzzy', () => {
  assert.equal(redirectAllowed('https://claude.ai/api/mcp/auth_callback'), true);
  assert.equal(redirectAllowed('http://evil.example/cb'), false);
  assert.equal(redirectAllowed('https://claude.ai/cb#frag'), false);
  assert.equal(redirectAllowed('javascript:alert(1)'), false);
  const reg = ['https://claude.ai/api/mcp/auth_callback', 'http://localhost/callback'];
  assert.equal(redirectMatches(reg, 'https://claude.ai/api/mcp/auth_callback'), true);
  assert.equal(redirectMatches(reg, 'http://localhost:54321/callback'), true);
  assert.equal(redirectMatches(reg, 'http://localhost:54321/other'), false);
  assert.equal(redirectMatches(reg, 'https://claude.ai/api/mcp/auth_callback/x'), false);
  assert.equal(redirectMatches(reg, 'https://claude.ai.evil.example/api/mcp/auth_callback'), false);
});

test('client ID metadata documents: allowlisted https hosts only, self-consistent', () => {
  const id = 'https://claude.ai/oauth/claude-code-client-metadata';
  assert.equal(cimdAllowed(id, cfg.clientHosts), true);
  assert.equal(cimdAllowed('https://evil.example/meta', cfg.clientHosts), false);
  assert.equal(cimdAllowed('http://claude.ai/meta', cfg.clientHosts), false);
  assert.equal(cimdAllowed('https://claude.ai:8443/meta', cfg.clientHosts), false);
  const c = parseClientMetadata(id, { client_id: id, client_name: 'Claude <b>Code</b>', redirect_uris: ['http://localhost/callback', 'ftp://x'] });
  assert.equal(c.client_name, 'Claude bCode/b');
  assert.deepEqual(c.redirect_uris, ['http://localhost/callback']);
  assert.throws(() => parseClientMetadata(id, { client_id: 'https://claude.ai/other', redirect_uris: ['https://claude.ai/cb'] }), /does not match/);
  assert.throws(() => parseClientMetadata(id, { client_id: id, redirect_uris: ['https://claude.ai/cb'], token_endpoint_auth_method: 'client_secret_basic' }), /public/);
  assert.throws(() => parseRegistration({ redirect_uris: ['http://evil.example/cb'] }), /redirect_uris/);
  assert.equal(parseRegistration({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }).kind, 'dcr');
});

test('scopes default to read; signed consent requests resist tampering and expire', () => {
  assert.deepEqual(parseScope(''), ['watchtower:read']);
  assert.deepEqual(parseScope('watchtower:write admin'), ['watchtower:read', 'watchtower:write']);
  const r = { client_id: 'c', client_name: 'n', redirect_uri: 'https://claude.ai/cb', state: 's', code_challenge: 'x'.repeat(43), scope: ['watchtower:read' as const], resource: 'https://wt.example.com/mcp', exp: Math.floor(Date.now() / 1000) + 60 };
  const signed = signRequest(cfg, r);
  assert.deepEqual(verifyRequest(cfg, signed), r);
  const [body] = signed.split('.');
  const forged = Buffer.from(JSON.stringify({ ...r, scope: ['watchtower:read', 'watchtower:write'] })).toString('base64url');
  assert.equal(verifyRequest(cfg, `${forged}.${signed.split('.')[1]}`), null);
  assert.equal(verifyRequest(cfg, signed, Date.now() + 120_000), null);
  assert.equal(verifyRequest(oauthConfig({ ...env, WATCHTOWER_API_TOKEN: 'another-owner-secret-9' })!, signed), null);
  assert.ok(body !== undefined);
});

test('throttle', () => {
  const t = new Throttle(2, 1000);
  t.fail('ip', 0);
  t.fail('ip', 10);
  assert.equal(t.blocked('ip', 20), true);
  assert.equal(t.blocked('ip', 2000), false);
});

test('the /mcp guard: static token, open localhost, authless read, 401 with resource metadata', async () => {
  const app = (o: Parameters<typeof mcpGuard>[0]) => {
    const a = new Hono();
    a.use('/mcp', mcpGuard(o));
    a.all('/mcp', (c) => c.text(String(c.get('mcpAccess' as never))));
    return a;
  };
  const call = (a: Hono, auth?: string) => a.request('/mcp', { method: 'POST', headers: auth !== undefined ? { Authorization: auth } : {} });

  const open = app({ token: undefined, oauth: null, authless: 'off' });
  assert.equal(await (await call(open)).text(), 'full');

  const locked = app({ token: 'tok', oauth: cfg, authless: 'off' });
  assert.equal(await (await call(locked, 'Bearer tok')).text(), 'full');
  const r = await call(locked);
  assert.equal(r.status, 401);
  assert.match(r.headers.get('www-authenticate') ?? '', /resource_metadata="https:\/\/wt\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/);
  assert.match((await call(locked, 'Bearer nope')).headers.get('www-authenticate') ?? '', /invalid_token/);

  const authless = app({ token: 'tok', oauth: null, authless: 'read' });
  assert.equal(await (await call(authless)).text(), 'read');
  assert.equal((await call(authless, 'Bearer wrong')).status, 401);
});
