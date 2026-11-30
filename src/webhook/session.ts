/**
 * Session Webhook Receiver for Watchtower
 *
 * Accepts session data from external sources (Claude Code hooks, Cursor, etc.)
 * and ingests them into watchtower.coding_sessions.
 *
 * POST /webhooks/session
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Context } from 'hono';
import { extractLessons } from '../brain/extract.js';
import { recordLessons } from '../brain/service.js';
import { parseRawContent, turnsFromMessages, type Turn } from '../brain/transcript.js';
import { buildTurnRows, recordTurns } from '../brain/turns.js';
import { queryWatchtower } from '../lib/db.js';
import { inngest } from '../inngest/client.js';
import { logger } from '../lib/logger.js';
import { redactSecrets } from '../lib/redact.js';
import { CODING_SESSION_SOURCES } from '../types.js';
import { currentIdentity } from '../lib/identity.js';
import { teamMode } from '../team/members.js';

// =============================================================================
// SCHEMA
// =============================================================================

const SessionWebhookMessageSchema = z.object({
  role: z.string(),
  content: z.string(),
  timestamp: z.string(),
  tool_name: z.string().optional(),
});

const SessionWebhookSchema = z.object({
  session_key: z.string(),
  source: z.enum(CODING_SESSION_SOURCES).default('claude_code'),
  project_slug: z.string().optional(),
  messages: z.array(SessionWebhookMessageSchema).optional(),
  files_touched: z.array(z.string()).optional(),
  tools_used: z.array(z.string()).optional(),
  duration_minutes: z.number().optional(),
  message_count: z.number().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  session_started_at: z.string().optional(),
  session_ended_at: z.string().optional(),
  cwd: z.string().optional(),
  cwd_is_repo: z.boolean().optional(),
  model: z.string().max(200).optional(),
  git_head: z.string().regex(/^[0-9a-f]{7,64}$/).optional(),
});

// =============================================================================
// TYPES
// =============================================================================

interface InsertedSessionRow {
  id: string;
}

// =============================================================================
// TRANSCRIPT CAP
// =============================================================================

export const MAX_RAW_CONTENT = 50_000;
const HEAD_CHARS = 10_000;

/**
 * Keep the start (the task) and the end (where it was fixed or given up)
 * of a long transcript. Keeping only the first 50,000 characters, as
 * before, threw away the resolution of every long session.
 */
export function capTranscript(raw: string, max = MAX_RAW_CONTENT): string {
  if (raw.length <= max) return raw;
  const marker = '\n[…] (middle of transcript omitted)\n';
  const head = raw.slice(0, HEAD_CHARS);
  const tail = raw.slice(raw.length - (max - HEAD_CHARS - marker.length));
  // Start the tail on a turn boundary so the brain parses whole turns.
  const boundary = tail.search(/\n\[[a-z_:\w.-]+\] /);
  return head + marker + (boundary > 0 && boundary < 2000 ? tail.slice(boundary + 1) : tail);
}

// =============================================================================
// HANDLER
// =============================================================================

export async function handleSessionWebhook(c: Context): Promise<Response> {
  // Read raw body
  let rawBody: string;
  try {
    rawBody = await c.req.text();
  } catch {
    return c.json({ error: 'Failed to read request body' }, 400);
  }

  // Parse JSON
  let jsonBody: unknown;
  try {
    jsonBody = JSON.parse(rawBody);
  } catch {
    return c.json({ error: 'Invalid JSON' }, 400);
  }

  // Validate with Zod
  const parseResult = SessionWebhookSchema.safeParse(jsonBody);
  if (!parseResult.success) {
    const issues = parseResult.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    return c.json({ error: 'Validation failed', issues }, 400);
  }

  const body = parseResult.data;

  logger.info(
    { sessionKey: body.session_key, source: body.source, projectSlug: body.project_slug },
    '[Watchtower/SessionWebhook] Received session webhook',
  );

  const projectSlug = body.project_slug !== undefined ? body.project_slug : null;

  // Compute message_count and derived fields from messages if provided
  let messageCount = body.message_count;
  let filesTouched = body.files_touched;
  let toolsUsed = body.tools_used;
  let durationMinutes = body.duration_minutes;

  const messages = body.messages;
  if (messages !== undefined && messages.length > 0) {
    // Derive message_count if not explicitly provided
    if (messageCount === undefined) {
      messageCount = messages.length;
    }

    // Derive tools_used from messages if not explicitly provided
    if (toolsUsed === undefined) {
      const toolSet = new Set<string>();
      for (const msg of messages) {
        if (msg.tool_name !== undefined) {
          toolSet.add(msg.tool_name);
        }
      }
      if (toolSet.size > 0) {
        toolsUsed = Array.from(toolSet);
      }
    }

    // Derive duration from message timestamps if not explicitly provided
    if (durationMinutes === undefined && messages.length >= 2) {
      const timestamps = messages
        .map((m) => new Date(m.timestamp).getTime())
        .filter((t) => !Number.isNaN(t))
        .sort((a, b) => a - b);

      if (timestamps.length >= 2) {
        const firstTs = timestamps[0];
        const lastTs = timestamps[timestamps.length - 1];
        durationMinutes = Math.round((lastTs - firstTs) / 60000);
      }
    }
  }

  // Build insert payload
  const insertPayload: Record<string, unknown> = {
    session_key: body.session_key,
    source: body.source,
  };

  if (messageCount !== undefined) {
    insertPayload.message_count = messageCount;
  }
  if (durationMinutes !== undefined) {
    insertPayload.duration_minutes = durationMinutes;
  }
  if (filesTouched !== undefined) {
    insertPayload.files_touched = filesTouched;
  }
  if (toolsUsed !== undefined) {
    insertPayload.tools_used = toolsUsed;
  }
  // Build metadata with raw_content for the analyzer
  const sessionMetadata: Record<string, unknown> = {};
  if (body.metadata !== undefined) {
    for (const [k, v] of Object.entries(body.metadata)) {
      sessionMetadata[k] = v;
    }
  }

  // Build raw_content from messages so the analyzer and the brain have
  // content to work with.
  if (messages !== undefined && messages.length > 0) {
    const lines = messages.map((msg) => {
      const tag = msg.tool_name !== undefined && (msg.role === 'tool' || msg.role === 'tool_error') ? `${msg.role}:${msg.tool_name}` : msg.role;
      return `[${tag}] ${msg.content}`;
    });
    sessionMetadata.raw_content = capTranscript(lines.join('\n'));
  } else if (typeof sessionMetadata.raw_content === 'string') {
    sessionMetadata.raw_content = capTranscript(sessionMetadata.raw_content);
  }

  if (body.cwd !== undefined) sessionMetadata.cwd = body.cwd;
  if (body.model !== undefined) insertPayload.model = body.model;
  if (body.git_head !== undefined) insertPayload.git_head = body.git_head;
  // Omitted means unknown. Never default it to false.
  if (body.cwd_is_repo !== undefined) sessionMetadata.cwd_is_repo = body.cwd_is_repo;
  if (projectSlug !== null) {
    insertPayload.project_slug = projectSlug;
    sessionMetadata.project_slug = projectSlug;
  }

  if (Object.keys(sessionMetadata).length > 0) {
    insertPayload.metadata = sessionMetadata;
  }
  if (body.session_started_at !== undefined) {
    insertPayload.session_started_at = body.session_started_at;
  }
  if (body.session_ended_at !== undefined) {
    insertPayload.session_ended_at = body.session_ended_at;
  }

  // Redact secrets from metadata before storage
  if (insertPayload.metadata !== undefined) {
    const metaStr = JSON.stringify(insertPayload.metadata);
    const { redacted, redactionCount } = redactSecrets(metaStr);
    if (redactionCount > 0) {
      insertPayload.metadata = JSON.parse(redacted) as Record<string, unknown>;
      logger.info({ sessionKey: body.session_key, redactionCount }, '[Watchtower/SessionWebhook] Redacted secrets from metadata');
    }
  }

  // A Stop that carries the same transcript as the last one changes
  // nothing; the hash lets the analyzer skip it.
  const rawForHash = (insertPayload.metadata as Record<string, unknown> | undefined)?.raw_content;
  const contentHash = typeof rawForHash === 'string' && rawForHash.length > 0
    ? createHash('sha256').update(rawForHash).digest('hex')
    : null;
  if (contentHash !== null) insertPayload.content_hash = contentHash;

  // Team scopes: the session belongs to whoever captured it, and one
  // person cannot overwrite another's session by reusing its key.
  const who = currentIdentity();
  const callerMember = who?.kind === 'member' ? who.member_id : null;
  if (await teamMode()) {
    const { data: existing } = await queryWatchtower('coding_sessions').select('member_id').eq('session_key', body.session_key).maybeSingle();
    const owner = (existing as { member_id: string | null } | null)?.member_id ?? null;
    if (existing !== null && owner !== callerMember) return c.json({ error: 'that session belongs to someone else' }, 403);
  }
  insertPayload.member_id = callerMember;

  // Upsert by session_key. Claude Code fires Stop at the end of every
  // turn, and SessionStart may have written the row first, so a plain
  // insert rejected every Stop after the first as a duplicate key and
  // the stored transcript froze at turn one. The latest Stop wins.
  const { data: insertedRow, error: insertError } = await queryWatchtower('coding_sessions')
    .upsert(insertPayload, { onConflict: 'session_key' })
    .select('id')
    .single();

  if (insertError !== null) {
    logger.error(
      { error: insertError.message, sessionKey: body.session_key },
      '[Watchtower/SessionWebhook] Failed to insert session',
    );
    return c.json({ error: 'Failed to store session', detail: insertError.message }, 500);
  }

  const insertedData = insertedRow as InsertedSessionRow | null;
  if (insertedData === null) {
    return c.json({ error: 'Insert returned no data' }, 500);
  }

  // The brain, deterministic part: no model, a few milliseconds. Runs
  // inline so lessons exist even with no job runner. Failure here must
  // never turn a stored session into an error the hook reads as lost.
  let lessonsRecorded = 0;
  let turnsRecorded = 0;
  try {
    const raw = (insertPayload.metadata as Record<string, unknown> | undefined)?.raw_content;
    let turns: Turn[] = [];
    if (messages !== undefined && messages.length > 0) {
      turns = turnsFromMessages(messages.map((m) => ({ ...m, content: redactSecrets(m.content).redacted })));
    } else if (typeof raw === 'string' && raw.length > 0) {
      turns = parseRawContent(raw);
    }
    if (turns.length > 0) {
      lessonsRecorded = await recordLessons(insertedData.id, projectSlug, extractLessons(turns, projectSlug));
      try {
        turnsRecorded = await recordTurns(insertedData.id, projectSlug, body.source, buildTurnRows(turns, { inRepo: body.cwd_is_repo }));
      } catch (err) {
        logger.warn(
          { sessionId: insertedData.id, error: err instanceof Error ? err.message : String(err) },
          '[Watchtower/SessionWebhook] Stored, but recording turns failed',
        );
      }
    }
  } catch (err) {
    logger.warn(
      { sessionId: insertedData.id, error: err instanceof Error ? err.message : String(err) },
      '[Watchtower/SessionWebhook] Stored, but lesson extraction failed',
    );
  }

  // Queue the optional analyzer. The row is already stored, so a job
  // runner that is down must not turn a captured session into a 500
  // the hook would read as lost.
  try {
    await inngest.send({
      name: 'watchtower/coding-session.received',
      data: {
        session_id: insertedData.id,
        project_slug: projectSlug,
        content_hash: contentHash,
      },
    });
  } catch (err) {
    logger.warn(
      { sessionId: insertedData.id, error: err instanceof Error ? err.message : String(err) },
      '[Watchtower/SessionWebhook] Stored, but could not queue the analyzer',
    );
  }

  logger.info(
    { sessionId: insertedData.id, projectSlug, source: body.source },
    '[Watchtower/SessionWebhook] Session ingested successfully',
  );

  return c.json({
    status: 'ok',
    session_id: insertedData.id,
    lessons: lessonsRecorded,
    turns: turnsRecorded,
  });
}
