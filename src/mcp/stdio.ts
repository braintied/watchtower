#!/usr/bin/env node
/**
 * `watchtower-mcp`: Watchtower's MCP server over stdio.
 *
 *   claude mcp add watchtower -- npx -y @braintied/watchtower-capture watchtower-mcp
 *   (or, from a clone)  claude mcp add watchtower -- node /path/to/watchtower/dist/mcp/stdio.js
 *
 * Env: WATCHTOWER_URL (default http://localhost:5003), WATCHTOWER_API_TOKEN,
 *      WATCHTOWER_PROJECT (default project for tools called without one;
 *      otherwise the git origin of the working directory).
 *
 * stdout is the protocol. Everything else goes to stderr.
 */

import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { resolveProjectSlug } from '../project-slug.js';
import { httpBrain } from './client.js';
import { createWatchtowerMcpServer } from './tools.js';

function defaultProject(): string | null {
  const explicit = process.env.WATCHTOWER_PROJECT;
  if (explicit !== undefined && explicit.trim() !== '') return explicit.trim();
  try {
    return resolveProjectSlug(process.cwd(), process.env) ?? null;
  } catch {
    return null;
  }
}

const api = httpBrain();
const project = defaultProject();
serveStdio(() => createWatchtowerMcpServer(api, { defaultProject: project }), {
  onerror: (err) => process.stderr.write(`watchtower-mcp: ${err.message}\n`),
});
