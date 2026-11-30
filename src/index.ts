/**
 * Watchtower: capture, plus a brain.
 *
 * Captures coding-agent sessions into your Postgres, extracts what was
 * tried and what failed, and answers recall from hooks, HTTP and MCP.
 *
 * https://github.com/braintied/watchtower
 */

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { serve } from '@hono/node-server';
import { serve as inngestServe } from 'inngest/hono';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { inngest } from './inngest/client.js';
import { createSessionScanner } from './inngest/session-scanner.js';
import { createSessionAnalyzer } from './inngest/session-analyzer.js';
import { createRetention } from './inngest/retention.js';
import { handleSessionWebhook } from './webhook/session.js';
import { handleSessionStartWebhook } from './webhook/session-start.js';
import { brainRoutes } from './api/routes.js';
import { identityAuth, rejectCrossOrigin, requireOwner, resolveIdentity } from './api/auth.js';
import { addMember, listMembers, memberForToken, revokeMember } from './team/members.js';
import { otlpHandler } from './otel/receiver.js';
import { createGateway, gatewayConfig } from './gateway/app.js';
import { GatewayEventsSchema, recordGateway } from './gateway/record.js';
import { withIdentity } from './lib/identity.js';
import { oauthConfig } from './oauth/core.js';
import { mcpGuard, oauthRoutes } from './oauth/routes.js';
import { listGrants, revokeGrant } from './oauth/store.js';
import { brain } from './brain/service.js';
import { createWatchtowerMcpServer } from './mcp/tools.js';
import { assertDbConfigured, pingDb } from './lib/db.js';
import { logger } from './lib/logger.js';
import { getEmbedder } from './providers/embed.js';
import { getLlm } from './providers/llm.js';
import { WATCHTOWER_VERSION } from './version.js';
import { BOARD_CSP, BOARD_CSS, BOARD_HTML, BOARD_JS } from './board/assets.js';

assertDbConfigured();

const app = new Hono();
const token = process.env.WATCHTOWER_API_TOKEN;
const auth = identityAuth(token, memberForToken);

// Before every route but /health: a web page must not be able to write
// lessons into your agents' context (see rejectCrossOrigin).
const sameOrigin = rejectCrossOrigin(process.env.WATCHTOWER_ALLOWED_ORIGINS);
app.use('/webhooks/*', sameOrigin);
app.use('/api/*', sameOrigin);
app.use('/mcp', sameOrigin);
app.use('/v1/*', sameOrigin);

const allFunctions = [createSessionScanner(inngest), createSessionAnalyzer(inngest), createRetention(inngest)];

app.get('/health', async (c) => {
  if (c.req.query('deep') === '1') {
    const db = await pingDb().catch(() => false);
    return c.json({ status: db ? 'ok' : 'degraded', service: 'watchtower', version: WATCHTOWER_VERSION, db }, db ? 200 : 503);
  }
  return c.json({ status: 'ok', service: 'watchtower' });
});

// Inngest signs its own requests in cloud mode; no bearer here.
app.on(['GET', 'POST', 'PUT'], '/api/inngest', inngestServe({ client: inngest, functions: allFunctions }));

// A transcript is capped at 50,000 characters after parsing, but adapters
// may send messages[] with tool output; 16 MiB keeps a runaway POST out.
const limit = bodyLimit({ maxSize: 16 * 1024 * 1024, onError: (c) => c.json({ error: 'Payload too large' }, 413) });

app.use('/webhooks/*', auth, limit);
app.post('/webhooks/session', handleSessionWebhook);
app.post('/webhooks/session-start', handleSessionStartWebhook);

// OTLP/HTTP JSON receiver: agent telemetry becomes sessions. Each
// reconstructed session goes through the same webhook, with the caller's
// own credentials, so it is redacted, extracted and authorized alike.
app.use('/v1/*', auth, limit);
for (const signal of ['logs', 'traces'] as const) {
  app.post(`/v1/${signal}`, (c) =>
    otlpHandler(signal, (payload) => {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const authz = c.req.header('authorization');
      if (authz !== undefined) headers.Authorization = authz;
      return Promise.resolve(app.fetch(new Request('http://watchtower.internal/webhooks/session', { method: 'POST', headers, body: JSON.stringify(payload) })));
    })(c),
  );
}

// The gateway (model-API proxy), mounted for cloud agents and apps. The
// provider's own Authorization header passes through, so Watchtower's
// token travels in X-Watchtower-Token instead.
const gw = gatewayConfig();
const internalIngest = (authz: string | undefined) => (payload: Record<string, unknown>) => {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (authz !== undefined) headers.Authorization = authz;
  return Promise.resolve(app.fetch(new Request('http://watchtower.internal/webhooks/session', { method: 'POST', headers, body: JSON.stringify(payload) })));
};
app.use('/gateway/*', sameOrigin, async (c, next) => {
  const t = (c.req.header('x-watchtower-token') ?? '').trim();
  const id = await resolveIdentity(t, token, memberForToken);
  if (id === null) return c.json({ error: 'unauthorized: send your Watchtower token in X-Watchtower-Token' }, 401);
  c.set('gatewayToken' as never, t as never);
  return withIdentity(id, () => next());
});
app.route(
  '/gateway',
  createGateway({
    ...gw,
    bench: process.env.WATCHTOWER_GATEWAY_BENCH === '1',
    brief: (i) => brain.brief({ project: i.project, model: i.model, session_key: i.session_key, harness: i.harness, reason: 'startup' }),
    // The captured session belongs to whoever called: their own token goes to the webhook.
    record: (m, r, t) => recordGateway(m, r, internalIngest(t !== undefined && t !== '' ? `Bearer ${t}` : undefined)),
  }),
);

// Every /api route needs the token, except Inngest's (it signs its own).
// Guarding the prefix, not a list, means a new route cannot ship open.
app.use('/api/*', async (c, next) => (c.req.path.startsWith('/api/inngest') ? next() : auth(c, next)));
app.route('/api', brainRoutes());

// Connected OAuth clients: list and revoke (static token only, like all /api).
app.use('/api/oauth/*', requireOwner);
app.get('/api/oauth/grants', async (c) => c.json({ grants: await listGrants() }));
app.delete('/api/oauth/grants/:id', async (c) => {
  const id = c.req.param('id');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return c.json({ error: 'id must be a uuid' }, 400);
  return (await revokeGrant(id)) ? c.json({ id, revoked: true }) : c.json({ error: 'no active grant with that id' }, 404);
});

// Standalone gateways (watchtower gateway) report here.
app.post('/api/gateway/events', async (c) => {
  const parsed = GatewayEventsSchema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) return c.json({ error: 'Validation failed' }, 400);
  await recordGateway(parsed.data.messages, parsed.data.request as never, internalIngest(c.req.header('authorization')));
  return c.json({ ok: true });
});

// Team members (owner only). A member's token is shown once, at creation.
app.use('/api/members', requireOwner);
app.use('/api/members/*', requireOwner);
app.get('/api/members', async (c) => c.json({ members: await listMembers() }));
app.post('/api/members', async (c) => {
  if (token === undefined || token === '') return c.json({ error: 'set WATCHTOWER_API_TOKEN before adding members: without it, anyone who reaches the server is the owner' }, 409);
  const body = (await c.req.json().catch(() => ({}))) as { name?: unknown };
  if (typeof body.name !== 'string' || body.name.trim() === '') return c.json({ error: 'name is required' }, 400);
  const r = await addMember(body.name);
  return c.json({ ...r.member, token: r.token }, 201, { 'Cache-Control': 'no-store' });
});
app.delete('/api/members/:id', async (c) => {
  const id = c.req.param('id');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return c.json({ error: 'id must be a uuid' }, 400);
  return (await revokeMember(id)) ? c.json({ id, revoked: true }) : c.json({ error: 'no active member with that id' }, 404);
});

// MCP over Streamable HTTP, stateless: one server instance per request.
// /mcp takes the static token, an OAuth access token (remote clients such
// as claude.ai, when WATCHTOWER_PUBLIC_URL is set), or nothing in
// read-only authless mode. Read-only callers get only read-only tools.
const mcpFull = createMcpHandler(() => createWatchtowerMcpServer(brain));
const mcpRead = createMcpHandler(() => createWatchtowerMcpServer(brain, { readOnly: true }));
const oauth = oauthConfig();
const authless = process.env.WATCHTOWER_MCP_AUTHLESS === 'read' ? 'read' : 'off';
if (oauth !== null) {
  app.route('/', oauthRoutes(oauth));
  logger.info({ resource: `${oauth.publicUrl}/mcp` }, '[Watchtower] remote MCP with OAuth enabled');
}
if (authless === 'read') logger.warn({}, '[Watchtower] WATCHTOWER_MCP_AUTHLESS=read: anyone who can reach /mcp can read your history');
app.use('/mcp', mcpGuard({ token, oauth, authless, lookup: memberForToken }));
app.all('/mcp', (c) => (c.get('mcpAccess' as never) === 'read' ? mcpRead : mcpFull).fetch(c.req.raw));

// The board. Static assets carry no data; the page reads the API with the
// token you type, so serving it needs no auth.
const boardHeaders = { 'Content-Security-Policy': BOARD_CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-cache' };
app.get('/board', (c) => c.html(BOARD_HTML, 200, boardHeaders));
app.get('/board/app.js', (c) => c.body(BOARD_JS, 200, { ...boardHeaders, 'Content-Type': 'text/javascript; charset=utf-8' }));
app.get('/board/app.css', (c) => c.body(BOARD_CSS, 200, { ...boardHeaders, 'Content-Type': 'text/css; charset=utf-8' }));
app.get('/', (c) => c.redirect('/board'));

const port = parseInt(process.env.PORT !== undefined && process.env.PORT !== '' ? process.env.PORT : '5003', 10);

serve({ fetch: app.fetch, port }, (info) => {
  const llm = getLlm();
  const embedder = getEmbedder();
  logger.info(
    {
      port: info.port,
      version: WATCHTOWER_VERSION,
      auth: token !== undefined && token !== '' ? 'bearer' : 'off',
      llm: llm === null ? 'none' : `${llm.name}:${llm.model}`,
      embeddings: embedder === null ? 'none' : embedder.id,
    },
    'Watchtower listening',
  );
  if (token === undefined || token === '') {
    logger.warn({}, 'WATCHTOWER_API_TOKEN is not set: anyone who can reach this port can read recalled lessons. Fine on localhost; set it before exposing the server.');
  }
});
