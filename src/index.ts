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
import { bearerAuth, rejectCrossOrigin } from './api/auth.js';
import { otlpHandler } from './otel/receiver.js';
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
const auth = bearerAuth(token);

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

// Every /api route needs the token, except Inngest's (it signs its own).
// Guarding the prefix, not a list, means a new route cannot ship open.
app.use('/api/*', async (c, next) => (c.req.path.startsWith('/api/inngest') ? next() : auth(c, next)));
app.route('/api', brainRoutes());

// MCP over Streamable HTTP, stateless: one server instance per request.
const mcp = createMcpHandler(() => createWatchtowerMcpServer(brain));
app.use('/mcp', auth);
app.all('/mcp', (c) => mcp.fetch(c.req.raw));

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
