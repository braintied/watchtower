/**
 * POST /v1/logs and /v1/traces: OTLP/HTTP JSON from any agent.
 *
 * Point an exporter here (protocol http/json) and its sessions arrive in
 * Watchtower like any other capture: lessons, fingerprints, turns.
 *
 *   CLAUDE_CODE_ENABLE_TELEMETRY=1 OTEL_LOGS_EXPORTER=otlp \
 *   OTEL_EXPORTER_OTLP_PROTOCOL=http/json OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:5003
 *
 * Telemetry is thinner than a transcript, so it only fills gaps: a session
 * the hook or a disk adapter already captured is left as it is.
 */

import { gunzipSync } from 'node:zlib';
import type { Context } from 'hono';
import { queryWatchtower } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { redactSecrets } from '../lib/redact.js';
import { stripInvisible } from '../brain/sanitize.js';
import { lastModel, toMessages, type OtelMessage } from './genai.js';
import { parseLogs, parseTraces } from './otlp.js';

export const MAX_MESSAGES_PER_SESSION = 2000;
const MAX_BODY = 16 * 1024 * 1024;

export type Ingest = (payload: Record<string, unknown>) => Promise<Response>;

async function readBody(c: Context): Promise<unknown> {
  const type = (c.req.header('content-type') ?? '').toLowerCase();
  if (type.includes('protobuf')) throw new HttpError(415, 'Watchtower accepts OTLP/HTTP JSON only: set the exporter protocol to http/json');
  let buf: Buffer = Buffer.from(await c.req.arrayBuffer());
  if ((c.req.header('content-encoding') ?? '').toLowerCase() === 'gzip') buf = gunzipSync(buf, { maxOutputLength: MAX_BODY });
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

class HttpError extends Error {
  constructor(
    readonly status: 400 | 415,
    message: string,
  ) {
    super(message);
  }
}

export function otlpHandler(signal: 'logs' | 'traces', ingest: Ingest) {
  return async (c: Context): Promise<Response> => {
    if ((process.env.WATCHTOWER_OTEL ?? 'on') === 'off') return c.json({ error: 'the OTLP receiver is off (WATCHTOWER_OTEL=off)' }, 404);
    let body: unknown;
    try {
      body = await readBody(c);
    } catch (e) {
      if (e instanceof HttpError) return c.json({ error: e.message }, e.status);
      return c.json({ error: 'Could not read the body' }, 400);
    }
    const records = signal === 'logs' ? parseLogs(body) : parseTraces(body);
    const genai = process.env.WATCHTOWER_OTEL_GENAI === '1';
    const project = c.req.query('project') ?? null;
    const messages = records.flatMap((r) => toMessages(r, { project, genai }));
    const result = await store(messages, ingest);
    logger.info({ signal, records: records.length, messages: messages.length, ...result }, '[Watchtower/OTLP] Received');
    // ExportLogsServiceResponse / ExportTraceServiceResponse: empty is success.
    return c.json({});
  };
}

/** Captures Watchtower may rebuild a session from (a richer capture wins). */
const THIN_CAPTURES = new Set(['otel', 'gateway']);

export async function store(messages: Array<Omit<OtelMessage, 'role'> & { role: OtelMessage['role']; dedupe_key?: string }>, ingest: Ingest, capture: 'otel' | 'gateway' = 'otel'): Promise<{ sessions: number; ingested: number; skipped: number }> {
  if (messages.length === 0) return { sessions: 0, ingested: 0, skipped: 0 };
  const rows = messages.map((m) => ({ ...m, dedupe_key: m.dedupe_key ?? null, content: stripInvisible(redactSecrets(m.content).redacted) }));
  // Rows with a key are written once per session (the gateway sees every
  // turn's history again); only sessions that gained a row are rebuilt.
  const keyed = rows.filter((r) => r.dedupe_key !== null);
  const plain = rows.filter((r) => r.dedupe_key === null);
  const fresh = new Set<string>();
  if (plain.length > 0) {
    const { error } = await queryWatchtower('otel_messages').insert(plain);
    if (error !== null) throw new Error(`otel insert failed: ${error.message}`);
    for (const r of plain) fresh.add(r.session_key);
  }
  if (keyed.length > 0) {
    const { data, error } = await queryWatchtower('otel_messages').upsert(keyed, { onConflict: 'session_key,dedupe_key', ignoreDuplicates: true }).select('session_key');
    if (error !== null) throw new Error(`otel insert failed: ${error.message}`);
    for (const r of (data ?? []) as Array<{ session_key: string }>) fresh.add(r.session_key);
  }

  const keys = [...fresh];
  let ingested = 0;
  let skipped = 0;
  for (const key of keys) {
    const { data: existing } = await queryWatchtower('coding_sessions').select('metadata').eq('session_key', key).maybeSingle();
    const meta = (existing as { metadata?: { capture?: string; raw_content?: string } } | null)?.metadata;
    // A session-start row alone holds no transcript: telemetry may fill it.
    if (!THIN_CAPTURES.has(meta?.capture ?? '') && typeof meta?.raw_content === 'string' && meta.raw_content !== '') {
      skipped++;
      continue;
    }
    const { data, error: e } = await queryWatchtower('otel_messages')
      .select('session_key, source, project_slug, model, role, content, tool_name, at')
      .eq('session_key', key)
      .order('at', { ascending: true })
      .order('id', { ascending: true })
      .limit(MAX_MESSAGES_PER_SESSION);
    if (e !== null) throw new Error(`otel read failed: ${e.message}`);
    const all = (data ?? []) as OtelMessage[];
    const msgs = all.filter((m) => m.role !== 'meta');
    if (msgs.length === 0) continue;
    const first = all[0]!;
    const project = [...all].reverse().find((m) => m.project_slug !== null)?.project_slug ?? null;
    const model = lastModel(all);
    const payload: Record<string, unknown> = {
      session_key: key,
      source: first.source,
      messages: msgs.map((m) => ({ role: m.role, content: m.content, timestamp: m.at, ...(m.tool_name !== null ? { tool_name: m.tool_name } : {}) })),
      metadata: { capture },
      session_started_at: first.at,
      session_ended_at: all[all.length - 1]!.at,
    };
    if (project !== null) payload.project_slug = project;
    if (model !== null) payload.model = model.slice(0, 200);
    const res = await ingest(payload);
    if (!res.ok) logger.warn({ key, status: res.status }, '[Watchtower/OTLP] ingest failed');
    else ingested++;
  }
  return { sessions: keys.length, ingested, skipped };
}
