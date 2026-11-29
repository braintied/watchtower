/**
 * Session-capture adapters — one per agent/IDE.
 *
 * WHY AN ADAPTER REGISTRY AND NOT A SCRIPT PER TOOL
 * -------------------------------------------------
 * Watchtower's original capture was Claude Code only, because its hooks fire
 * from Claude Code's own lifecycle. Everything else was invisible. A day's
 * sessions then contained none of the work-graph identity another audit had
 * already asked for, and a second pass re-derived the same conclusion because
 * the first finding lived somewhere nothing could read.
 *
 * The lesson is not "add Codex". It is that which tool ran the work should not
 * determine whether the work is remembered. So sources are data, not code
 * branches: an adapter declares where its transcripts live and how to read one,
 * and the runner does discovery, POSTing, idempotency, and reporting.
 *
 * Adding a source is `detect` + `discover` + `parse`, roughly thirty lines.
 *
 * MEASURED LANDSCAPE, 2026-07-27 (this machine)
 *   claude-code   ~5.0G   captured already, by hooks — deliberately not duplicated here
 *   codex          514G   2,833 rollouts   <- the whole corpus was invisible
 *   cursor         1.2G   2 transcripts
 *   opencode       132M   SQLite, 0 sessions (installed, unused)
 *   antigravity    161M   7 protobuf conversations
 *   gemini-cli       —    config and credentials only, no transcripts exist
 *
 * An adapter for an empty source is not wasted: opencode's schema is correct
 * today, so the first real session is captured without anyone noticing it needs
 * wiring. That is the difference between a registry and a to-do list.
 */

import { closeSync, createReadStream, openSync, readFileSync, readSync, readdirSync, statSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';

import type { CapturedMessage, SessionPayload } from './types.js';

export type { CapturedMessage, SessionPayload };

/** A discovered, not-yet-parsed session. Shape is adapter-private beyond mtimeMs. */
export interface DiscoveredSession {
  mtimeMs: number;
  [key: string]: unknown;
}

export interface SessionAdapter {
  /** Stable id, used by --only and in logs. */
  readonly id: string;
  /** Value written to coding_sessions.source; must be accepted by the webhook enum. */
  readonly source: string;
  /**
   * May this adapter's payload go to `POST /webhooks/session`? Default true.
   *
   * False for a BACKFILL adapter — one writing turns onto session rows some
   * other producer already owns. The webhook is not a passive recorder: on
   * `origin/main` it reassigns `turn_index` itself as a per-role ordinal over
   * the messages it kept (ignoring the ones the payload supplies), upserts with
   * `metadata = EXCLUDED.metadata`, and sets `coding_sessions.message_count =
   * EXCLUDED.message_count` outright.
   *
   * For the Claude adapters all three are destructive. The reassigned ordinals
   * collide with the hook-owned assistant numbering this package went to
   * trouble to reproduce; the metadata overwrite strips `human_authored` and
   * `redacted` off every row it touches; and a `claude-history` payload
   * carrying 22 typed prompts would overwrite the real `message_count` of a
   * 400-message session — the number `session-analysis-trigger` gates on.
   *
   * So they persist and do not post. The session rows already exist: the hooks
   * create them at SessionStart, which is the whole reason these adapters key
   * on `claude:<uuid>`.
   */
  readonly postsSession?: boolean;
  /** Is this tool present on this machine at all? */
  detect(): boolean;
  /** Sessions touched since `sinceMs`. Cheap: stat only, no parsing. */
  discover(sinceMs: number): DiscoveredSession[];
  /** Full parse. Returns null when a session has no forwardable content. */
  parse(file: DiscoveredSession): Promise<SessionPayload | null>;
}

// Only durable conversational content is forwarded. Reasoning traces and tool
// OUTPUT are excluded — they are the bulk of the bytes and are not what anyone
// searches for later. Tool NAMES are kept, as a facet.
export const FORWARDED_ROLES = new Set<string>(['user', 'assistant']);
export const MAX_MESSAGE_CHARS = 20_000;

export function truncate(text: string): string {
  return text.length > MAX_MESSAGE_CHARS
    ? `${text.slice(0, MAX_MESSAGE_CHARS)}\n…[truncated ${text.length - MAX_MESSAGE_CHARS} chars]`
    : text;
}

/** Content is a string, or an array of typed parts. Both shapes appear. */
export function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part !== null && typeof part === 'object' && typeof part.text === 'string') return part.text;
      return '';
    })
    .filter((t) => t !== '')
    .join('\n');
}

/**
 * An assistant turn can surface in more than one stream of the same transcript.
 * Collapse on (role, content) rather than picking a stream, because which
 * stream carries a given turn is not consistent across sessions — a lesson from
 * Codex, where the only copy of the work-graph conclusion lived in the stream
 * the first parser dropped.
 */
export function dedupeMessages(messages: CapturedMessage[]): CapturedMessage[] {
  const seen = new Set<string>();
  return messages.filter((m) => {
    const key = `${m.role}${m.content}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// codex
// ─────────────────────────────────────────────────────────────────────────────

const CODEX_ROOT = path.join(homedir(), '.codex', 'sessions');

function walkRollouts(dir: string, sinceMs: number, out: DiscoveredSession[] = []): DiscoveredSession[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkRollouts(full, sinceMs, out);
      continue;
    }
    if (!name.endsWith('.jsonl') || !name.startsWith('rollout-')) continue;
    if (st.mtimeMs < sinceMs) continue;
    out.push({ path: full, mtimeMs: st.mtimeMs });
  }
  return out;
}

/**
 * File headers of a Codex `apply_patch` body: Add / Update / Delete File, and
 * the destination of a Move. Codex has no read or write tool of its own; every
 * edit goes through apply_patch, so these are the files it touched.
 *
 * The patch reaches the rollout in three shapes, all seen on this machine:
 * inside an `exec` custom_tool_call's JavaScript (`tools.apply_patch("*** Begin
 * Patch\n*** Add File: /abs/path\n…")`, newlines as the two characters
 * backslash-n: 689 of 7,078 exec calls across 40 rollouts on 2026-10-15), as an
 * `apply_patch` custom tool's raw input with real newlines, or JSON-escaped
 * inside function_call arguments. A path ends at either newline form or a
 * closing quote.
 */
const CODEX_PATCH_FILE = /\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)(?=\\n|\n|\\"|"|$)/g;

/** Absolute paths a Codex tool call's patch names. Relative ones resolve against the session cwd. */
export function codexPatchFiles(body: string, cwd: string | null): string[] {
  const files: string[] = [];
  for (const match of body.matchAll(CODEX_PATCH_FILE)) {
    const raw = match[1];
    if (raw === undefined) continue;
    const trimmed = raw.trim();
    if (trimmed === '') continue;
    if (path.isAbsolute(trimmed)) {
      files.push(trimmed);
    } else if (cwd !== null) {
      files.push(path.resolve(cwd, trimmed));
    }
  }
  return files;
}

/** A Codex tool call, kept until its output says whether it failed. */
export interface CodexCall {
  name: string;
  input: string;
}

/** The command or input a Codex tool call ran, for a `tool` message. */
export function codexCallInput(name: string, body: string): string {
  try {
    const args = JSON.parse(body) as Record<string, unknown>;
    const cmd = args['command'] ?? args['cmd'];
    if (Array.isArray(cmd)) {
      // ["bash", "-lc", "npm test"] -> "npm test"
      const parts = cmd.map(String);
      const last = parts[parts.length - 1] ?? '';
      return (parts.length >= 3 && /^-?l?c$/.test(parts[parts.length - 2]?.replace(/^-+/, '') ?? '') ? last : parts.join(' ')).slice(0, 300);
    }
    if (typeof cmd === 'string') return cmd.slice(0, 300);
    for (const k of ['file_path', 'path', 'query', 'url']) {
      if (typeof args[k] === 'string') return String(args[k]).slice(0, 300);
    }
  } catch {
    // apply_patch and other custom tools pass raw text.
  }
  const firstLine = body.split('\n').find((l) => l.trim() !== '') ?? '';
  return `${name === 'apply_patch' ? 'apply_patch ' : ''}${firstLine}`.slice(0, 300);
}

/**
 * Did this Codex tool output report a failure? Returns the error text, or
 * null for success. Two shapes are in the wild: a JSON string with
 * `metadata.exit_code`, and a plain "Exit code: N" header.
 */
export function codexToolFailure(output: unknown): string | null {
  let text = typeof output === 'string' ? output : extractText(output);
  let exitCode: number | null = null;
  try {
    const parsed = JSON.parse(text) as { output?: unknown; metadata?: { exit_code?: unknown } };
    if (parsed !== null && typeof parsed === 'object') {
      if (typeof parsed.metadata?.exit_code === 'number') exitCode = parsed.metadata.exit_code;
      if (typeof parsed.output === 'string') text = parsed.output;
    }
  } catch {
    // plain text
  }
  if (exitCode === null) {
    const m = /^\s*(?:Exit code|Process exited with code):?\s*(-?\d+)/im.exec(text);
    if (m !== null) exitCode = Number(m[1]);
  }
  const failed = exitCode !== null ? exitCode !== 0 : /^\s*(?:error|failed|apply_patch verification failed)\b/i.test(text);
  if (!failed) return null;
  return text.trim().slice(0, 1500);
}

export const codexAdapter = {
  id: 'codex',
  source: 'codex',
  detect: () => existsSync(CODEX_ROOT),
  discover: (sinceMs: number) => walkRollouts(CODEX_ROOT, sinceMs),

  /**
   * STREAMED, not read whole. readFileSync fails on 137 of 2,833 rollouts with
   * Node's ~512MB string cap; the largest here is 10GB. Those files are large
   * BECAUSE they hold long working sessions, so a whole-file read succeeds on
   * every trivial session and silently drops the most substantial work — a
   * failure correlated with value, which is the worst kind.
   */
  async parse(file: DiscoveredSession) {
    const messages = [];
    const toolsUsed = new Set<string>();
    // Patch bodies are kept until session_meta has given the cwd that
    // resolves their relative paths. Only the bodies that name a file.
    const patchBodies: string[] = [];
    // call_id -> call, so a failed output can be paired with what ran.
    const calls = new Map<string, CodexCall>();
    let meta = null;
    let firstTs = null;
    let lastTs = null;

    const rl = createInterface({
      input: createReadStream(String(file['path']), { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });

    for await (const line of rl) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      let entry;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue; // a torn line must not lose the rest of the session
      }

      const ts = typeof entry.timestamp === 'string' ? entry.timestamp : null;
      if (ts !== null) {
        if (firstTs === null) firstTs = ts;
        lastTs = ts;
      }

      const payload = entry.payload;
      if (payload === null || typeof payload !== 'object') continue;

      if (entry.type === 'session_meta' && meta === null) {
        meta = {
          id: typeof payload.id === 'string' ? payload.id : null,
          cwd: typeof payload.cwd === 'string' ? payload.cwd : null,
          originator: typeof payload.originator === 'string' ? payload.originator : null,
          cliVersion: typeof payload.cli_version === 'string' ? payload.cli_version : null,
        };
        continue;
      }

      // event_msg/agent_message is the rendered text the user sees, and it is
      // NOT always duplicated into a response_item. The 2026-07-21 work-graph
      // conclusion exists ONLY here.
      if (entry.type === 'event_msg') {
        if (payload.type !== 'agent_message') continue;
        const text = extractText(payload.message ?? payload.text ?? payload.content).trim();
        if (text === '') continue;
        messages.push({ role: 'assistant', content: truncate(text), timestamp: ts ?? new Date().toISOString() });
        continue;
      }

      if (entry.type !== 'response_item') continue;

      if (payload.type === 'custom_tool_call' || payload.type === 'function_call') {
        if (typeof payload.name === 'string') toolsUsed.add(payload.name);
        const body = typeof payload.input === 'string'
          ? payload.input
          : (typeof payload.arguments === 'string' ? payload.arguments : '');
        if (body.includes('*** ')) patchBodies.push(body);
        if (typeof payload.call_id === 'string') {
          const name = typeof payload.name === 'string' ? payload.name : 'tool';
          calls.set(payload.call_id, { name, input: codexCallInput(name, body) });
        }
        continue;
      }

      // Failed tool calls are what the brain learns from. Successful
      // output is never forwarded (see FORWARDED_ROLES).
      if ((payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') && process.env.WATCHTOWER_CAPTURE_TOOL_ERRORS !== '0') {
        const error = codexToolFailure(payload.output);
        if (error === null) continue;
        const call = typeof payload.call_id === 'string' ? calls.get(payload.call_id) : undefined;
        const name = call?.name ?? 'tool';
        const at = ts ?? new Date().toISOString();
        if (call !== undefined && call.input !== '') messages.push({ role: 'tool', content: call.input, timestamp: at, tool_name: name });
        messages.push({ role: 'tool_error', content: error, timestamp: at, tool_name: name });
        continue;
      }

      const isAgent = payload.type === 'agent_message';
      if (payload.type !== 'message' && !isAgent) continue;
      const role = isAgent ? 'assistant' : (typeof payload.role === 'string' ? payload.role : '');
      if (!FORWARDED_ROLES.has(role)) continue; // 'developer' is system scaffolding

      const text = extractText(payload.content).trim();
      if (text === '') continue;
      messages.push({ role, content: truncate(text), timestamp: ts ?? new Date().toISOString() });
    }

    if (meta === null || messages.length === 0) return null;
    const deduped = dedupeMessages(messages);
    const filesTouched = new Set<string>();
    for (const body of patchBodies) {
      for (const f of codexPatchFiles(body, meta.cwd)) filesTouched.add(f);
    }

    return {
      session_key: `codex:${meta.id ?? path.basename(String(file['path']), '.jsonl')}`,
      source: 'codex',
      project_slug: meta.cwd !== null ? path.basename(meta.cwd) : undefined,
      cwd: meta.cwd ?? undefined,
      messages: deduped,
      tools_used: toolsUsed.size > 0 ? [...toolsUsed] : undefined,
      files_touched: filesTouched.size > 0 ? [...filesTouched] : undefined,
      mentioned_paths: filesTouched.size > 0 ? [...filesTouched] : undefined,
      message_count: deduped.length,
      session_started_at: firstTs ?? undefined,
      session_ended_at: lastTs ?? undefined,
      metadata: {
        originator: meta.originator,
        cli_version: meta.cliVersion,
        cwd: meta.cwd,
        rollout_file: path.basename(String(file['path'])),
      },
    };
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// cursor
// ─────────────────────────────────────────────────────────────────────────────

const CURSOR_ROOT = path.join(homedir(), '.cursor', 'projects');

export const cursorAdapter = {
  id: 'cursor',
  source: 'cursor',
  detect: () => existsSync(CURSOR_ROOT),

  discover(sinceMs: number) {
    const out = [];
    for (const projectDir of readdirSync(CURSOR_ROOT)) {
      const agentRoot = path.join(CURSOR_ROOT, projectDir, 'agent-transcripts');
      if (!existsSync(agentRoot)) continue;
      for (const sessionDir of readdirSync(agentRoot)) {
        const full = path.join(agentRoot, sessionDir, `${sessionDir}.jsonl`);
        if (!existsSync(full)) continue;
        const st = statSync(full);
        if (st.mtimeMs < sinceMs) continue;
        out.push({ path: full, mtimeMs: st.mtimeMs, projectDir, sessionId: sessionDir });
      }
    }
    return out;
  },

  async parse(file: DiscoveredSession) {
    const messages = [];
    for (const line of readFileSync(String(file['path']), 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      let entry;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const role = typeof entry.role === 'string' ? entry.role : '';
      if (!FORWARDED_ROLES.has(role)) continue;
      const text = extractText(entry.message).trim();
      if (text === '') continue;
      messages.push({ role, content: truncate(text), timestamp: new Date(Number(file['mtimeMs'])).toISOString() });
    }
    if (messages.length === 0) return null;

    // Cursor flattens the absolute path (Users-alice-src-my-app);
    // the trailing segment matches the basename other sources produce, so work
    // lands against one project rather than a per-tool duplicate.
    const segments = String(file['projectDir']).split('-');
    return {
      session_key: `cursor:${file['sessionId']}`,
      source: 'cursor',
      project_slug: segments[segments.length - 1] ?? String(file['projectDir']),
      messages,
      message_count: messages.length,
      session_ended_at: new Date(Number(file['mtimeMs'])).toISOString(),
      metadata: { project_dir: String(file['projectDir']) },
    };
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// opencode
//
// SQLite rather than files: session / message / part, where message.data and
// part.data are JSON blobs. Measured on this machine 2026-09-14: `message.data`
// carries role/model/path/tokens bookkeeping and ZERO conversational text (0 of
// 2,401 rows have content/text/parts). The words live in the sibling `part`
// table, keyed by `part.message_id` -> `message.id`:
//
//   part.data by type, per role:
//     text       {"type":"text","text":"…"}          assistant AND user words
//     reasoning  {"type":"reasoning","text":"…"}     chain-of-thought — DROPPED
//     tool       {"type":"tool","tool":"bash","state":{"input":{"command"|"filePath"}}}
//     file       {"type":"file","url":"data:…;base64"}  user attachment — DROPPED
//     step-start / step-finish                        noise — DROPPED
//
// Read-only, and via the sqlite3 CLI rather than a driver dependency: this
// script must stay runnable from a bare launchd job with no install step.
// ─────────────────────────────────────────────────────────────────────────────

const OPENCODE_DB = path.join(homedir(), '.local', 'share', 'opencode', 'opencode.db');

function sqlite(db: string, sql: string): Record<string, unknown>[] {
  try {
    const out = execFileSync('sqlite3', ['-json', '-readonly', db, sql], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    }).trim();
    return out === '' ? [] : JSON.parse(out);
  } catch {
    return [];
  }
}

/** `time_*` columns are epoch ms; accept a seconds value defensively, as discover does. */
function opencodeMs(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n > 1e12 ? n : n * 1000;
}

/**
 * `session.model` is a JSON object (`{"id":"deepseek/deepseek-v4-pro",…}`) on
 * this machine, or a bare id on older rows. Return the raw `id`; downstream
 * reconciles provider/model — this package stores what the row said.
 */
function opencodeSessionModelId(model: unknown): string | undefined {
  if (model === null || model === undefined) return undefined;
  if (typeof model === 'object') {
    const id = (model as Record<string, unknown>)['id'];
    return typeof id === 'string' && id !== '' ? id : undefined;
  }
  if (typeof model === 'string') {
    const trimmed = model.trim();
    if (trimmed === '') return undefined;
    if (!trimmed.startsWith('{')) return trimmed;
    try {
      const id = (JSON.parse(trimmed) as Record<string, unknown>)['id'];
      return typeof id === 'string' && id !== '' ? id : undefined;
    } catch {
      return trimmed;
    }
  }
  return undefined;
}

// Absolute POSIX paths inside tool commands. Conservative on purpose: only
// well-known roots, so prose and log noise cannot mint phantom repos. Mirrors
// project-slug's own ABSOLUTE_PATH so a path mentioned here resolves there.
const OPENCODE_ABS_PATH = /\/(?:Users|home|opt|srv|var|private)\/[^\s'"`,;:)\]}]+/g;

/**
 * Pure mapping from raw opencode rows to a `SessionPayload`.
 *
 * Separated from `parse` so the mapping — where every field's provenance lives
 * — is unit-testable against fixtures rather than a live sqlite3 CLI. `parse`
 * is only I/O: it reads the two tables and hands the rows here.
 */
export function buildOpencodePayload(
  session: {
    id: string;
    directory?: string;
    title?: string;
    model?: unknown;
    mtimeMs: number;
  },
  messages: Record<string, unknown>[],
  parts: Record<string, unknown>[],
): SessionPayload | null {
  const roleByMessage = new Map<string, string>();
  let firstAssistantModelId: string | undefined;
  let firstUserModelId: string | undefined;
  let earliestMs: number | null = null;

  for (const row of messages) {
    const mid = typeof row['id'] === 'string' ? row['id'] : '';
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(String(row['data'] ?? '{}')) as Record<string, unknown>;
    } catch {
      continue;
    }
    const role = typeof data['role'] === 'string' ? data['role'] : '';
    if (mid !== '') roleByMessage.set(mid, role);
    const ts = opencodeMs(row['time_created']);
    if (ts !== null && (earliestMs === null || ts < earliestMs)) earliestMs = ts;

    // Model provenance, in priority order: the first assistant message's own
    // `modelID`, then the session's `model`, then a user message's nested
    // `model.modelID`. Messages are ordered by time_created, so "first" is the
    // earliest row of that role.
    if (role === 'assistant' && firstAssistantModelId === undefined) {
      const modelID = typeof data['modelID'] === 'string' ? data['modelID'] : '';
      if (modelID !== '') firstAssistantModelId = modelID;
    } else if (role === 'user' && firstUserModelId === undefined) {
      const nested = data['model'];
      if (nested !== null && typeof nested === 'object') {
        const modelID = (nested as Record<string, unknown>)['modelID'];
        if (typeof modelID === 'string' && modelID !== '') firstUserModelId = modelID;
      }
    }
  }

  const out: CapturedMessage[] = [];
  const toolsUsed = new Set<string>();
  const filesTouched = new Set<string>();
  const mentionedPaths = new Set<string>();

  for (const row of parts) {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(String(row['data'] ?? '{}')) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = typeof data['type'] === 'string' ? data['type'] : '';
    const mid = typeof row['message_id'] === 'string' ? row['message_id'] : '';
    const ts = opencodeMs(row['time_created']);
    if (ts !== null && (earliestMs === null || ts < earliestMs)) earliestMs = ts;

    if (type === 'text') {
      const role = roleByMessage.get(mid) ?? '';
      if (!FORWARDED_ROLES.has(role)) continue;
      const text = typeof data['text'] === 'string' ? data['text'] : '';
      if (text.trim() === '') continue;
      out.push({
        role,
        content: truncate(text),
        timestamp: ts !== null ? new Date(ts).toISOString() : new Date(session.mtimeMs).toISOString(),
      });
      continue;
    }

    if (type === 'tool') {
      const tool = typeof data['tool'] === 'string' ? data['tool'] : '';
      if (tool !== '') toolsUsed.add(tool);
      const state = data['state'];
      if (state === null || typeof state !== 'object') continue;
      const input = (state as Record<string, unknown>)['input'];
      if (input === null || typeof input !== 'object') continue;
      const inp = input as Record<string, unknown>;
      const filePath = typeof inp['filePath'] === 'string' ? inp['filePath'] : '';
      if (filePath !== '' && path.isAbsolute(filePath)) {
        filesTouched.add(filePath);
        mentionedPaths.add(filePath);
      }
      const command = typeof inp['command'] === 'string' ? inp['command'] : '';
      if (command !== '') {
        for (const match of command.matchAll(OPENCODE_ABS_PATH)) {
          mentionedPaths.add(match[0]);
        }
      }
      continue;
    }

    // reasoning / step-start / step-finish / file — never forwarded, never stored.
  }

  if (out.length === 0) return null;
  const deduped = dedupeMessages(out);

  const model =
    firstAssistantModelId ?? opencodeSessionModelId(session.model) ?? firstUserModelId;

  const metadata: Record<string, unknown> = {};
  if (session.title !== undefined) metadata['title'] = session.title;
  if (session.directory !== undefined) metadata['directory'] = session.directory;
  if (model !== undefined) metadata['model'] = model;

  const base = session.directory !== undefined ? path.basename(session.directory) : '';

  return {
    session_key: `opencode:${session.id}`,
    source: 'opencode',
    project_slug: base === '' ? undefined : base,
    cwd: session.directory,
    messages: deduped,
    tools_used: toolsUsed.size > 0 ? [...toolsUsed] : undefined,
    files_touched: filesTouched.size > 0 ? [...filesTouched] : undefined,
    mentioned_paths: mentionedPaths.size > 0 ? [...mentionedPaths] : undefined,
    message_count: deduped.length,
    session_started_at: earliestMs !== null ? new Date(earliestMs).toISOString() : undefined,
    session_ended_at: new Date(session.mtimeMs).toISOString(),
    metadata,
  };
}

export const opencodeAdapter = {
  id: 'opencode',
  source: 'opencode',
  detect: () => existsSync(OPENCODE_DB),

  discover(sinceMs: number) {
    // time_* are epoch MILLISECONDS (~1.79e12). The first cut compared a
    // millisecond `last_ms` against `Math.floor(sinceMs / 1000)` seconds, so
    // the HAVING predicate never filtered and every session passed the window.
    return sqlite(
      OPENCODE_DB,
      `SELECT s.id, s.directory, s.title, s.model, MAX(m.time_updated) AS last_ms
         FROM session s JOIN message m ON m.session_id = s.id
        GROUP BY s.id
       HAVING COALESCE(last_ms,0) > ${Math.floor(sinceMs)}`,
    ).map((row) => ({
      sessionId: row.id,
      directory: row.directory,
      title: row.title,
      model: row.model,
      mtimeMs: Number(row.last_ms) > 1e12 ? Number(row.last_ms) : Number(row.last_ms) * 1000,
    }));
  },

  async parse(file: DiscoveredSession) {
    const id = String(file['sessionId']);
    const escaped = id.replace(/'/g, "''");

    // The conversation is NOT in message.data — measured 0 of 2,401 rows carry
    // content/text/parts; message.data is role/model/path/tokens bookkeeping.
    // The words live in the sibling `part` table, keyed by message_id. Read the
    // session's own message ids so the parts query is bounded by the session.
    const messages = sqlite(
      OPENCODE_DB,
      `SELECT id, data, time_created FROM message
        WHERE session_id = '${escaped}'
        ORDER BY time_created ASC`,
    );

    const idList = messages
      .map((m) => `'${String(m.id).replace(/'/g, "''")}'`)
      .join(',');
    const parts =
      idList === ''
        ? []
        : sqlite(
            OPENCODE_DB,
            `SELECT message_id, data, time_created FROM part
              WHERE message_id IN (${idList})
              ORDER BY time_created ASC`,
          );

    return buildOpencodePayload(
      {
        id,
        directory: typeof file['directory'] === 'string' ? file['directory'] : undefined,
        title: typeof file['title'] === 'string' ? file['title'] : undefined,
        model: file['model'],
        mtimeMs: Number(file['mtimeMs']),
      },
      messages,
      parts,
    );
  },
};


// ─────────────────────────────────────────────────────────────────────────────
// grok (xAI Grok Build / Grok CLI)
//
// Sessions live at ~/.grok/sessions/<url-encoded-cwd>/<session-id>/ with:
//   chat_history.jsonl  — durable turns (type: system|user|assistant|reasoning|tool_result)
//   summary.json        — id, cwd, title, timestamps, model
//   events.jsonl        — tool_started / tool_completed (tool names only; not bulk)
//
// Like codex: not captured by Claude Code hooks. Grok has its own hook system and
// can load Claude settings, but the Claude hooks use snake_case field names and
// hardcode source=claude_code, so live hook capture is a separate gap. This
// adapter makes every Grok session on disk visible the same way codex is.
// ─────────────────────────────────────────────────────────────────────────────

const GROK_ROOT = path.join(homedir(), '.grok', 'sessions');

function decodeGrokPathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function isSyntheticGrokUser(entry: Record<string, unknown>): boolean {
  // Grok injects system-reminder / user_info blocks as type=user with synthetic_reason.
  if (typeof entry.synthetic_reason === 'string' && entry.synthetic_reason !== '') return true;
  const text = extractText(entry.content).trim();
  if (text === '') return true;
  // Scaffold-only lines (no real <user_query>) are not conversational content.
  if (text.includes('<user_info>') && !text.includes('<user_query>')) return true;
  if (text.startsWith('<system-reminder>') || text.includes('\n<system-reminder>')) {
    if (!text.includes('<user_query>')) return true;
  }
  return false;
}

/** Prefer the human-readable <user_query> body when present. */
function grokUserText(entry: Record<string, unknown>): string {
  const raw = extractText(entry.content).trim();
  const m = raw.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/);
  if (m !== null && m[1].trim() !== '') return m[1].trim();
  return raw;
}

/**
 * Grok's file tools and the argument that names the file, read off 3,600
 * sessions in ~/.grok/sessions on 2026-10-15. Mirrors what the Claude Stop
 * hook counts as touched (Edit / Write / Read file_path): files read or
 * written, not directories listed or searched.
 */
const GROK_FILE_ARGUMENT: Readonly<Record<string, string>> = {
  read_file: 'target_file',
  search_replace: 'file_path',
  write: 'file_path',
};

export interface GrokToolPaths {
  readonly files: string[];
  readonly mentioned: string[];
}

/**
 * Paths one Grok tool call touched or mentioned. `argumentsJson` is the
 * `tool_calls[].arguments` string exactly as chat_history.jsonl stores it.
 * Files under the session's own Grok directory (its terminal logs) are tool
 * plumbing, not work, so they never count.
 */
export function grokToolPaths(name: string, argumentsJson: unknown, grokRoot: string): GrokToolPaths {
  const files: string[] = [];
  const mentioned: string[] = [];
  if (typeof argumentsJson !== 'string') return { files, mentioned };
  let args: unknown;
  try {
    args = JSON.parse(argumentsJson);
  } catch {
    return { files, mentioned };
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return { files, mentioned };
  const fileKey = GROK_FILE_ARGUMENT[name];
  if (fileKey !== undefined) {
    const value: unknown = Reflect.get(args, fileKey);
    if (typeof value === 'string' && path.isAbsolute(value) && !isUnder(value, grokRoot)) {
      files.push(value);
      mentioned.push(value);
    }
  }
  const command: unknown = Reflect.get(args, 'command');
  if (typeof command === 'string') {
    for (const match of command.matchAll(OPENCODE_ABS_PATH)) {
      if (!isUnder(match[0], grokRoot)) mentioned.push(match[0]);
    }
  }
  return { files, mentioned };
}

function isUnder(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

export interface GrokSegmentStats {
  /** "- Unique target files (N): a, b, c" — every path a compacted tool call targeted. */
  readonly targets: string[];
  /** "- Tools used: grep (7), read_file (5)" — tool names only. */
  readonly tools: string[];
}

/**
 * The statistics header of one `compaction/segment_NNN.md`.
 *
 * Grok compacts chat_history.jsonl in place. The turns it drops, and their
 * tool calls, survive only in these segment records, so a session captured
 * after compaction had no files at all: 0.0% files_touched for grok over the
 * 14 days to 2026-10-15. grok:01a132cf-… alone had 30 segments.
 */
export function parseGrokSegmentStats(text: string): GrokSegmentStats {
  const targets: string[] = [];
  const tools: string[] = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('## Summary')) break;
    const target = line.match(/^- Unique target files \(\d+\): (.+)$/);
    if (target !== null && target[1] !== undefined) {
      for (const entry of target[1].split(', ')) {
        const trimmed = entry.trim();
        if (path.isAbsolute(trimmed)) targets.push(trimmed);
      }
      continue;
    }
    const used = line.match(/^- Tools used: (.+)$/);
    if (used !== null && used[1] !== undefined) {
      for (const entry of used[1].split(', ')) {
        const name = entry.replace(/\s*\(\d+\)\s*$/, '').trim();
        if (name !== '') tools.push(name);
      }
    }
  }
  return { targets, tools };
}

/**
 * A segment's target list names directories too (list_dir, grep path). A path
 * that is the parent of any other known path is a directory; drop it, along
 * with Grok's own session plumbing. `known` is every target of every segment
 * plus the files the live tool calls named: on grok:01a132cf-… a worktree's
 * `docs/changelog` was listed in one segment and its files in another.
 */
export function grokSegmentFiles(
  targets: readonly string[],
  known: readonly string[],
  grokRoot: string,
): string[] {
  const kept: string[] = [];
  for (const candidate of targets) {
    if (isUnder(candidate, grokRoot)) continue;
    const parent = known.some((other) => other.startsWith(`${candidate}${path.sep}`));
    if (parent) continue;
    kept.push(candidate);
  }
  return kept;
}

/** True only for a path that exists now and is a directory. */
function isDirectoryNow(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/** The statistics header sits in the first few KB of a ~750 KB segment file. */
const GROK_SEGMENT_HEAD_BYTES = 64 * 1024;

function readHead(file: string, bytes: number): string {
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

export const grokAdapter: SessionAdapter = {
  id: 'grok',
  source: 'grok',
  detect: () => existsSync(GROK_ROOT),

  discover(sinceMs: number) {
    const out: DiscoveredSession[] = [];
    if (!existsSync(GROK_ROOT)) return out;
    for (const cwdEnc of readdirSync(GROK_ROOT)) {
      const cwdDir = path.join(GROK_ROOT, cwdEnc);
      let st;
      try {
        st = statSync(cwdDir);
      } catch {
        continue;
      }
      if (!st.isDirectory()) continue;
      for (const sessionId of readdirSync(cwdDir)) {
        const sessionDir = path.join(cwdDir, sessionId);
        const history = path.join(sessionDir, 'chat_history.jsonl');
        if (!existsSync(history)) continue;
        let histSt;
        try {
          histSt = statSync(history);
        } catch {
          continue;
        }
        if (histSt.mtimeMs < sinceMs) continue;
        out.push({
          path: history,
          sessionDir,
          sessionId,
          cwdEncoded: cwdEnc,
          mtimeMs: histSt.mtimeMs,
        });
      }
    }
    return out;
  },

  async parse(file: DiscoveredSession) {
    const messages: CapturedMessage[] = [];
    const toolsUsed = new Set<string>();
    const filesTouched = new Set<string>();
    const mentionedPaths = new Set<string>();
    let firstTs: string | null = null;
    let lastTs: string | null = null;

    // summary.json is small and authoritative for id/cwd/times when present.
    let summary: Record<string, unknown> | null = null;
    const summaryPath = path.join(String(file['sessionDir']), 'summary.json');
    if (existsSync(summaryPath)) {
      try {
        summary = JSON.parse(readFileSync(summaryPath, 'utf8')) as Record<string, unknown>;
      } catch {
        summary = null;
      }
    }

    if (summary !== null) {
      if (typeof summary.created_at === 'string') firstTs = summary.created_at;
      if (typeof summary.updated_at === 'string') lastTs = summary.updated_at;
      else if (typeof summary.last_active_at === 'string') lastTs = summary.last_active_at;
    }

    // Tool names from the events stream when available (cheap; not the bulk output).
    const eventsPath = path.join(String(file['sessionDir']), 'events.jsonl');
    if (existsSync(eventsPath)) {
      try {
        for (const line of readFileSync(eventsPath, 'utf8').split('\n')) {
          const trimmed = line.trim();
          if (trimmed === '') continue;
          let entry: Record<string, unknown>;
          try {
            entry = JSON.parse(trimmed) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (entry.type === 'tool_started' || entry.type === 'tool_completed') {
            const name = typeof entry.tool_name === 'string'
              ? entry.tool_name
              : (typeof entry.name === 'string' ? entry.name : null);
            if (name !== null) toolsUsed.add(name);
          }
        }
      } catch {
        // events are optional enrichment
      }
    }

    const rl = createInterface({
      input: createReadStream(String(String(file['path'])), { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });

    for await (const line of rl) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }

      const kind = typeof entry.type === 'string' ? entry.type : '';
      // Skip system scaffolding, reasoning traces, and tool OUTPUT bulk.
      if (kind === 'system' || kind === 'reasoning' || kind === 'tool_result') continue;

      // Tool names, and the files they touched, live on assistant turns.
      if (kind === 'assistant' && Array.isArray(entry.tool_calls)) {
        for (const tc of entry.tool_calls) {
          if (tc === null || typeof tc !== 'object') continue;
          const name: unknown = Reflect.get(tc, 'name');
          if (typeof name !== 'string') continue;
          toolsUsed.add(name);
          const touched = grokToolPaths(name, Reflect.get(tc, 'arguments'), GROK_ROOT);
          for (const f of touched.files) filesTouched.add(f);
          for (const m of touched.mentioned) mentionedPaths.add(m);
        }
      }

      let role = '';
      let text = '';
      if (kind === 'user') {
        if (isSyntheticGrokUser(entry)) continue;
        role = 'user';
        text = grokUserText(entry);
      } else if (kind === 'assistant') {
        role = 'assistant';
        text = extractText(entry.content).trim();
      } else {
        continue;
      }

      if (!FORWARDED_ROLES.has(role) || text === '') continue;
      const ts =
        typeof entry.timestamp === 'string'
          ? entry.timestamp
          : (lastTs ?? new Date(Number(file['mtimeMs'])).toISOString());
      if (firstTs === null) firstTs = ts;
      lastTs = ts;
      messages.push({ role, content: truncate(text), timestamp: ts });
    }

    if (messages.length === 0) return null;
    const deduped = dedupeMessages(messages);

    // Turns compaction removed from chat_history.jsonl: their tool calls are
    // recorded only in compaction/segment_NNN.md.
    const compactionDir = path.join(String(file['sessionDir']), 'compaction');
    const segmentTargets: string[] = [];
    if (existsSync(compactionDir)) {
      for (const name of readdirSync(compactionDir)) {
        if (!/^segment_\d+\.md$/.test(name)) continue;
        let head: string;
        try {
          head = readHead(path.join(compactionDir, name), GROK_SEGMENT_HEAD_BYTES);
        } catch {
          continue; // a segment being rewritten must not lose the session
        }
        const stats = parseGrokSegmentStats(head);
        for (const tool of stats.tools) toolsUsed.add(tool);
        segmentTargets.push(...stats.targets);
      }
    }
    const known = [...segmentTargets, ...filesTouched];
    for (const f of grokSegmentFiles(segmentTargets, known, GROK_ROOT)) {
      // A directory that still exists is never a touched file, even when no
      // other listed path sits under it.
      if (isDirectoryNow(f)) continue;
      filesTouched.add(f);
      mentionedPaths.add(f);
    }

    // Grok's own count of chat turns survives compaction; the forwarded
    // messages do not. grok:01a132cf-… on 2026-10-15: num_chat_messages 26
    // (exactly its 12 user + 14 assistant stored rows), 2 forwardable turns
    // left on disk, so the payload said 2.
    const chatCount = summary !== null && typeof summary.num_chat_messages === 'number'
      ? summary.num_chat_messages
      : null;
    const messageCount = chatCount !== null && chatCount > deduped.length ? chatCount : deduped.length;

    const info = summary !== null && typeof summary.info === 'object' && summary.info !== null
      ? (summary.info as Record<string, unknown>)
      : null;
    const cwd =
      info !== null && typeof info.cwd === 'string'
        ? info.cwd
        : decodeGrokPathSegment(String(file['cwdEncoded'] ?? ''));
    const sessionId =
      info !== null && typeof info.id === 'string'
        ? info.id
        : String(file['sessionId']);

    return {
      session_key: `grok:${sessionId}`,
      source: 'grok',
      project_slug: cwd !== '' ? path.basename(cwd) : undefined,
      cwd: cwd !== '' ? cwd : undefined,
      messages: deduped,
      tools_used: toolsUsed.size > 0 ? [...toolsUsed] : undefined,
      files_touched: filesTouched.size > 0 ? [...filesTouched] : undefined,
      mentioned_paths: mentionedPaths.size > 0 ? [...mentionedPaths] : undefined,
      message_count: messageCount,
      session_started_at: firstTs ?? undefined,
      session_ended_at: lastTs ?? new Date(Number(file['mtimeMs'])).toISOString(),
      metadata: {
        cwd: cwd !== '' ? cwd : undefined,
        title:
          summary !== null && typeof summary.generated_title === 'string'
            ? summary.generated_title
            : (summary !== null && typeof summary.session_summary === 'string'
              ? summary.session_summary
              : undefined),
        model:
          summary !== null && typeof summary.current_model_id === 'string'
            ? summary.current_model_id
            : undefined,
        agent_name:
          summary !== null && typeof summary.agent_name === 'string'
            ? summary.agent_name
            : undefined,
      },
    };
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// claude-code (local JSONL transcripts)
//
// WHY THIS EXISTS DESPITE THE HOOKS
// ---------------------------------
// The hooks are live and they work, and they are not complete. Measured
// 2026-08-18: 4,452 of 9,197 claude_code sessions (48%) have any stored message
// body at all, and `coding_sessions.message_count` sums to ~2.4M against ~225k
// stored rows. The hooks capture what happens while they are installed and
// firing; a session that predates them, ran on a machine without them, or lost
// a curl to a network blip leaves a session row with no conversation in it.
// The transcript on disk has the whole thing.
//
// LAYOUT, MEASURED ON THIS MACHINE 2026-08-18
//   ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl          347 files  <- these
//   ~/.claude/projects/<encoded-cwd>/<sessionId>/subagents/*.jsonl  2,854  <- NOT these
//   ~/.claude/projects/<encoded-cwd>/<sessionId>/workflows/*.json
// Only the top-level `<sessionId>.jsonl` is the session. The `subagents/`
// siblings are one file per Task-tool subagent, and their user turns are the
// ORCHESTRATOR's briefs, not a person's — ingesting them would pour thousands
// of agent-written prompts into the founder corpus wearing role='user'. Hence
// depth-1 discovery, never a recursive walk.
//
// Retention is ~30 days (2.9 GB here, 2026-07-19 → 08-18), so this adapter
// backfills a rolling recent window and the database stays the fuller record
// for anything older. That asymmetry is the reason `claudeHistoryAdapter`
// below exists as well.
// ─────────────────────────────────────────────────────────────────────────────

const CLAUDE_PROJECTS_ROOT = path.join(homedir(), '.claude', 'projects');

/** Transient notices Claude Code writes as assistant turns. Not conversation. */
function isTransientAssistantNotice(text: string): boolean {
  if (text.startsWith('API Error:')) return true;
  if (text.includes('temporarily limiting requests')) return true;
  return false;
}

/**
 * Assistant text, exactly as `session-assistant-messages.sh` computes it:
 * the `text` parts of `message.content`, joined by newline. `thinking` and
 * `tool_use` parts are deliberately dropped — matching the hook matters more
 * than completeness here, because a different answer means a different
 * `turn_index` and a duplicated row.
 */
function claudeAssistantText(entry: Record<string, unknown>): string {
  const message = entry['message'];
  if (message === null || typeof message !== 'object') return '';
  const content = (message as Record<string, unknown>)['content'];
  if (!Array.isArray(content)) return extractText(content).trim();
  return content
    .map((part) => {
      if (part === null || typeof part !== 'object') return '';
      const typed = part as Record<string, unknown>;
      if (typed['type'] !== 'text') return '';
      return typeof typed['text'] === 'string' ? typed['text'] : '';
    })
    .filter((t) => t !== '')
    .join('\n')
    .trim();
}

/**
 * User text. `type: 'user'` covers both what the person typed AND every
 * `tool_result` the runtime feeds back, which is the bulk of them. Only the
 * string form and `text` parts are conversation.
 */
function claudeUserText(entry: Record<string, unknown>): string {
  if (entry['isMeta'] === true) return '';
  const message = entry['message'];
  if (message === null || typeof message !== 'object') return '';
  const content = (message as Record<string, unknown>)['content'];
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part === null || typeof part !== 'object') return '';
      const typed = part as Record<string, unknown>;
      if (typed['type'] !== 'text') return ''; // tool_result, image, …
      return typeof typed['text'] === 'string' ? typed['text'] : '';
    })
    .filter((t) => t !== '')
    .join('\n')
    .trim();
}

export const claudeAdapter: SessionAdapter = {
  id: 'claude',
  source: 'claude_code',
  // Backfill onto hook-owned session rows. See SessionAdapter.postsSession.
  postsSession: false,
  detect: () => existsSync(CLAUDE_PROJECTS_ROOT),

  discover(sinceMs: number) {
    const out: DiscoveredSession[] = [];
    if (!existsSync(CLAUDE_PROJECTS_ROOT)) return out;
    for (const projectDir of readdirSync(CLAUDE_PROJECTS_ROOT)) {
      const dir = path.join(CLAUDE_PROJECTS_ROOT, projectDir);
      let dirStat;
      try {
        dirStat = statSync(dir);
      } catch {
        continue;
      }
      if (!dirStat.isDirectory()) continue;
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.jsonl')) continue;
        const full = path.join(dir, name);
        let st;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        // Depth 1 only. A `<sessionId>/` directory is skipped here by virtue of
        // not ending in `.jsonl`; its subagent transcripts are never reached.
        if (!st.isFile()) continue;
        if (st.mtimeMs < sinceMs) continue;
        out.push({
          path: full,
          mtimeMs: st.mtimeMs,
          projectDir,
          sessionId: name.slice(0, -'.jsonl'.length),
        });
      }
    }
    return out;
  },

  /**
   * STREAMED. The largest transcript on this machine is 60 MB and several
   * exceed Node's string cap when concatenated; the codex adapter learned this
   * the expensive way (whole-file reads succeeded on every trivial session and
   * dropped the substantial ones).
   */
  async parse(file: DiscoveredSession) {
    const messages: CapturedMessage[] = [];
    const toolsUsed = new Set<string>();
    let cwd: string | null = null;
    let sessionIdFromFile: string | null = null;
    let firstTs: string | null = null;
    let lastTs: string | null = null;

    // Two independent ordinal namespaces, both counting EVERY entry of their
    // role including the ones that produce no row. See CapturedMessage.turn_index.
    let assistantOrdinal = -1;
    let userOrdinal = -1;

    const rl = createInterface({
      input: createReadStream(String(file['path']), { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });

    for await (const line of rl) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue; // a torn line must not lose the rest of the session
      }

      if (cwd === null && typeof entry['cwd'] === 'string' && entry['cwd'] !== '') {
        cwd = entry['cwd'];
      }
      if (sessionIdFromFile === null && typeof entry['sessionId'] === 'string') {
        sessionIdFromFile = entry['sessionId'];
      }

      const kind = typeof entry['type'] === 'string' ? entry['type'] : '';
      if (kind !== 'user' && kind !== 'assistant') continue;

      // A sidechain entry is a subagent turn spliced into the main transcript
      // by older Claude Code builds. Same reason the subagents/ directory is
      // skipped: those user turns are an orchestrator's, not a person's.
      if (entry['isSidechain'] === true) continue;

      const ts = typeof entry['timestamp'] === 'string' ? entry['timestamp'] : null;

      if (kind === 'assistant') {
        assistantOrdinal += 1;
        const message = entry['message'];
        if (message !== null && typeof message === 'object') {
          const content = (message as Record<string, unknown>)['content'];
          if (Array.isArray(content)) {
            for (const part of content) {
              if (part === null || typeof part !== 'object') continue;
              const typed = part as Record<string, unknown>;
              if (typed['type'] === 'tool_use' && typeof typed['name'] === 'string') {
                toolsUsed.add(typed['name']);
              }
            }
          }
        }
        const text = claudeAssistantText(entry);
        if (text === '' || isTransientAssistantNotice(text)) continue;
        if (ts !== null) {
          if (firstTs === null) firstTs = ts;
          lastTs = ts;
        }
        messages.push({
          role: 'assistant',
          content: truncate(text),
          timestamp: ts ?? new Date(Number(file['mtimeMs'])).toISOString(),
          turn_index: assistantOrdinal,
          metadata: { ingest: 'claude_jsonl' },
        });
        continue;
      }

      userOrdinal += 1;
      const text = claudeUserText(entry);
      if (text === '') continue;
      if (ts !== null) {
        if (firstTs === null) firstTs = ts;
        lastTs = ts;
      }
      messages.push({
        role: 'user',
        content: truncate(text),
        timestamp: ts ?? new Date(Number(file['mtimeMs'])).toISOString(),
        turn_index: userOrdinal,
        metadata: { ingest: 'claude_jsonl' },
      });
    }

    if (messages.length === 0) return null;
    const deduped = dedupeMessages(messages);
    const sessionId = sessionIdFromFile ?? String(file['sessionId']);

    return {
      // `claude:<uuid>` — the key `~/.claude/hooks/lib/session-key.sh` resolves
      // and the only key `coding_sessions` carries for this source. Backfill has
      // to land on the EXISTING session rows; a second key form would mint twins,
      // which is exactly the defect that hook fixed on 2026-08-16.
      session_key: `claude:${sessionId}`,
      source: 'claude_code',
      project_slug: cwd !== null ? path.basename(cwd) : undefined,
      cwd: cwd ?? undefined,
      messages: deduped,
      tools_used: toolsUsed.size > 0 ? [...toolsUsed] : undefined,
      message_count: deduped.length,
      session_started_at: firstTs ?? undefined,
      session_ended_at: lastTs ?? new Date(Number(file['mtimeMs'])).toISOString(),
      metadata: {
        ingest: 'claude_jsonl',
        transcript_file: path.basename(String(file['path'])),
        project_dir: String(file['projectDir']),
        cwd,
      },
    };
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// claude-history (~/.claude/history.jsonl)
//
// One line per prompt the person actually typed, across every project, going
// back further than the transcripts do: 5,370 rows, 2026-07-09 → 08-17, ~472k
// chars, and — uniquely on this machine — ZERO machine markers. No
// task-notification, no system-reminder, no compaction summary. It is the
// purest channel of G's own words the fleet has.
//
// It exists as its own adapter because a session whose transcript has aged out
// of the 30-day window still has its prompts here. Without this, three months of
// direction is recoverable only for the last thirty days of it.
//
// Row shape: { display, pastedContents, timestamp (epoch ms), project, sessionId }
// ─────────────────────────────────────────────────────────────────────────────

const CLAUDE_HISTORY_FILE = path.join(homedir(), '.claude', 'history.jsonl');

/**
 * `turn_index` offset for history rows.
 *
 * Both this adapter and `claudeAdapter` write role='user' under the same
 * `claude:<uuid>` key, and their ordinals are NOT the same sequence — the
 * transcript counts tool_result entries that never appear here. Numbered from
 * zero they would upsert over each other on `(session_key, role, turn_index)`
 * and one channel would silently overwrite the other. A disjoint namespace is
 * how `session-event.sh` already keeps its tool rows apart (it uses 1,000,000);
 * 2,000,000 keeps this clear of both.
 */
export const CLAUDE_HISTORY_TURN_OFFSET = 2_000_000;

/** `/login`, `/clear` — a command, not a thing he said. */
function isBareSlashCommand(text: string): boolean {
  return /^\/[A-Za-z][\w:-]*$/.test(text.trim());
}

interface HistoryRow {
  display: string;
  timestamp: number;
  project: string;
}

export const claudeHistoryAdapter: SessionAdapter = {
  id: 'claude-history',
  source: 'claude_code',
  // Backfill onto hook-owned session rows. See SessionAdapter.postsSession.
  // This one is the sharpest case: its message_count is the typed-prompt count,
  // and the webhook would write it over the session's real one.
  postsSession: false,
  detect: () => existsSync(CLAUDE_HISTORY_FILE),

  discover(sinceMs: number) {
    if (!existsSync(CLAUDE_HISTORY_FILE)) return [];
    const bySession = new Map<string, HistoryRow[]>();
    for (const line of readFileSync(CLAUDE_HISTORY_FILE, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }
      const sessionId = typeof entry['sessionId'] === 'string' ? entry['sessionId'] : '';
      const display = typeof entry['display'] === 'string' ? entry['display'] : '';
      if (sessionId === '' || display.trim() === '') continue;
      const rows = bySession.get(sessionId) ?? [];
      rows.push({
        display,
        timestamp: typeof entry['timestamp'] === 'number' ? entry['timestamp'] : 0,
        project: typeof entry['project'] === 'string' ? entry['project'] : '',
      });
      bySession.set(sessionId, rows);
    }

    const out: DiscoveredSession[] = [];
    for (const [sessionId, rows] of bySession) {
      // The ordinal is assigned over ALL rows of the session, so a session is
      // offered whole or not at all. Filtering rows by `since` would renumber
      // the survivors and land them on someone else's turn_index.
      const newest = rows.reduce((max, r) => (r.timestamp > max ? r.timestamp : max), 0);
      if (newest < sinceMs) continue;
      out.push({ sessionId, rows, mtimeMs: newest });
    }
    return out;
  },

  async parse(file: DiscoveredSession) {
    const rows = file['rows'] as HistoryRow[];
    if (!Array.isArray(rows) || rows.length === 0) return null;

    const messages: CapturedMessage[] = [];
    let project = '';
    let ordinal = -1;
    for (const row of rows) {
      ordinal += 1;
      if (project === '' && row.project !== '') project = row.project;
      const display = row.display.trim();
      if (display === '' || isBareSlashCommand(display)) continue;
      messages.push({
        role: 'user',
        content: truncate(display),
        timestamp:
          row.timestamp > 0 ? new Date(row.timestamp).toISOString() : new Date(Number(file['mtimeMs'])).toISOString(),
        turn_index: CLAUDE_HISTORY_TURN_OFFSET + ordinal,
        metadata: { ingest: 'claude_history' },
      });
    }
    if (messages.length === 0) return null;

    const timestamps = rows.map((r) => r.timestamp).filter((t) => t > 0);
    return {
      session_key: `claude:${file['sessionId']}`,
      source: 'claude_code',
      project_slug: project !== '' ? path.basename(project) : undefined,
      cwd: project !== '' ? project : undefined,
      messages,
      message_count: messages.length,
      session_started_at:
        timestamps.length > 0 ? new Date(Math.min(...timestamps)).toISOString() : undefined,
      session_ended_at:
        timestamps.length > 0 ? new Date(Math.max(...timestamps)).toISOString() : undefined,
      metadata: { ingest: 'claude_history', project },
    };
  },
};

/**
 * Every adapter. Order is display order only.
 *
 * `claude` and `claude-history` were absent until 2026-08-18 on the reasoning
 * that the hooks already capture Claude Code. That was true of what the hooks
 * SEE and false of the corpus: 48% of claude_code sessions had no stored body,
 * and `~/.claude/history.jsonl` — the cleanest channel of typed direction on
 * the machine — had no reader at all. Both write onto the hooks' own
 * `claude:<uuid>` keys, so this is backfill, not a second producer.
 *
 * DELIBERATELY ABSENT:
 *  - gemini-cli: `~/.gemini` holds config and credentials, no transcripts.
 *    Recorded here so nobody re-checks.
 *  - antigravity: 7 conversations in protobuf (`.pb`). Needs a schema we do not
 *    have; the volume does not currently justify reverse-engineering one.
 *  - `~/.claude/projects/<sessionId>/subagents/*.jsonl`: 2,854 files whose
 *    role='user' turns are orchestrator briefs. Not a person.
 */
export const ADAPTERS: SessionAdapter[] = [
  codexAdapter,
  cursorAdapter,
  opencodeAdapter,
  grokAdapter,
  claudeAdapter,
  claudeHistoryAdapter,
];
