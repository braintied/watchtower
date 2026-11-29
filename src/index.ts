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
import { handleSessionWebhook } from './webhook/session.js';
import { handleSessionStartWebhook } from './webhook/session-start.js';
import { brainRoutes } from './api/routes.js';
import { bearerAuth, rejectCrossOrigin } from './api/auth.js';
import { brain } from './brain/service.js';
import { createWatchtowerMcpServer } from './mcp/tools.js';
import { assertDbConfigured, pingDb } from './lib/db.js';
import { logger } from './lib/logger.js';
import { getEmbedder } from './providers/embed.js';
import { getLlm } from './providers/llm.js';
import { WATCHTOWER_VERSION } from './version.js';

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

const allFunctions = [createSessionScanner(inngest), createSessionAnalyzer(inngest)];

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

app.use('/api/recall', auth);
app.use('/api/brief', auth);
app.use('/api/lessons', auth);
app.use('/api/lessons/*', auth);
app.use('/api/sessions/*', auth);
app.use('/api/stats', auth);
app.route('/api', brainRoutes());

// MCP over Streamable HTTP, stateless: one server instance per request.
const mcp = createMcpHandler(() => createWatchtowerMcpServer(brain));
app.use('/mcp', auth);
app.all('/mcp', (c) => mcp.fetch(c.req.raw));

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
