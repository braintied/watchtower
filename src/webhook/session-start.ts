/**
 * Session Start Webhook: record the session, answer with the brief.
 *
 * The SessionStart hook POSTs here. One request does two jobs:
 *   1. Upsert a minimal "active" row (never overwriting a Stop that got
 *      there first).
 *   2. When `recall` is true, return `brief`: what past sessions on this
 *      project learned, budgeted for Claude Code's 10,000-character
 *      additionalContext cap.
 *
 * POST /webhooks/session-start
 */

import { z } from 'zod';
import type { Context } from 'hono';
import { brain } from '../brain/service.js';
import { currentIdentity } from '../lib/identity.js';
import { queryWatchtower } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { CODING_SESSION_SOURCES } from '../types.js';

const SessionStartSchema = z.object({
  session_key: z.string().min(1),
  source: z.enum(CODING_SESSION_SOURCES).default('claude_code'),
  project_slug: z.string().optional(),
  directory: z.string().optional(),
  started_at: z.string(),
  /** startup | resume | clear | compact | fork, from the hook input. */
  reason: z.string().max(32).optional(),
  recall: z.boolean().optional(),
  max_chars: z.number().int().min(200).max(9500).optional(),
  /** Files changed in the working tree right now (git status). */
  files: z.array(z.string().max(500)).max(200).optional(),
  branch: z.string().max(200).optional(),
  /** `[wt:…]` ids already present in the repo's rules files. */
  rule_ids: z.array(z.string().regex(/^[0-9a-f]{8}$/)).max(500).optional(),
  /** The model the session runs, when the harness reports it (Claude Code's SessionStart does). */
  model: z.string().max(200).optional(),
  /** Lines the harness's own memory will load (Claude Code MEMORY.md); the brief skips repeats. */
  native_memory: z.array(z.string().max(300)).max(300).optional(),
});

export async function handleSessionStartWebhook(c: Context): Promise<Response> {
  let jsonBody: unknown;
  try {
    jsonBody = JSON.parse(await c.req.text());
  } catch {
    return c.json({ error: 'Invalid JSON' }, 400);
  }

  const parseResult = SessionStartSchema.safeParse(jsonBody);
  if (!parseResult.success) {
    const issues = parseResult.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    return c.json({ error: 'Validation failed', issues }, 400);
  }
  const body = parseResult.data;
  const project = body.project_slug !== undefined && body.project_slug !== '' ? body.project_slug : null;

  logger.info({ sessionKey: body.session_key, projectSlug: project, reason: body.reason }, '[Watchtower/SessionStart] Session started');

  const record = (async () => {
    const { error } = await queryWatchtower('coding_sessions').upsert(
      {
        session_key: body.session_key,
        source: body.source,
        project_slug: project,
        session_started_at: body.started_at,
        model: body.model ?? null,
        member_id: (() => {
          const who = currentIdentity();
          return who?.kind === 'member' ? who.member_id : null;
        })(),
        metadata: { status: 'active', directory: body.directory, project_slug: project, branch: body.branch },
      },
      { onConflict: 'session_key', ignoreDuplicates: true },
    );
    if (error !== null && !/duplicate|unique/i.test(error.message)) {
      logger.warn({ error: error.message, sessionKey: body.session_key }, '[Watchtower/SessionStart] Failed to record session start');
    }
  })();

  // The row must exist before the brief, so its injections can be logged against it.
  await record;
  if (body.model !== undefined) {
    // A resumed session can change model; the latest one is what is being measured.
    await queryWatchtower('coding_sessions').update({ model: body.model }).eq('session_key', body.session_key);
  }

  let brief = '';
  if (body.recall === true) {
    try {
      brief = await brain.brief({
        project,
        reason: body.reason ?? 'startup',
        max_chars: body.max_chars,
        files: body.files,
        known_rule_ids: body.rule_ids,
        session_key: body.session_key,
        model: body.model ?? null,
        harness: body.source,
        native_memory: body.native_memory,
      });
    } catch (err) {
      // No brief is better than a failed session start.
      logger.warn({ error: err instanceof Error ? err.message : String(err) }, '[Watchtower/SessionStart] Recall failed');
    }
  }
  return c.json({ status: 'ok', session_key: body.session_key, brief });
}
