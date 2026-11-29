/**
 * What agent telemetry means: OTLP records to session messages.
 *
 * Names verified against the emitters' own sources (late 2026):
 *  - Claude Code (code.claude.com/docs/en/monitoring-usage): log events
 *    with event.name "user_prompt", "assistant_response", "tool_result"
 *    (tool_name, success, error, tool_input / tool_parameters), "api_request"
 *    (model); session.id; spans claude_code.tool / claude_code.tool.execution.
 *  - Codex (codex-rs/otel): event.name "codex.user_prompt" (prompt),
 *    "codex.agent_response" (response), "codex.tool_result" (tool_name,
 *    arguments, success, output); conversation.id; model.
 *  - OpenTelemetry GenAI semantic conventions (Development status):
 *    execute_tool spans with gen_ai.tool.name, gen_ai.conversation.id,
 *    error.type. Version-dependent, so behind WATCHTOWER_OTEL_GENAI.
 *
 * Content is redacted by default in every emitter ("[REDACTED]",
 * "<REDACTED>"); those values are dropped, never stored. Identity
 * attributes (user.email, user.account_*, organization.id, host.*) are
 * never read at all: only role, text, tool, model and time leave here.
 */

import type { Attrs, OtelRecord } from './otlp.js';
import { CODING_SESSION_SOURCES, type CodingSessionSource } from '../types.js';

export interface OtelMessage {
  session_key: string;
  source: CodingSessionSource;
  project_slug: string | null;
  model: string | null;
  /** meta: carries only the model (e.g. from api_request); not a message. */
  role: 'user' | 'assistant' | 'tool' | 'tool_error' | 'meta';
  content: string;
  tool_name: string | null;
  at: string;
}

const MAX_CONTENT = 8000;

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : typeof v === 'number' ? String(v) : null);

export function isRedacted(v: string | null): boolean {
  return v === null || /^\s*[<[]?\s*redacted\s*[>\]]?\s*$/i.test(v);
}

function content(v: unknown): string | null {
  const s = str(v);
  if (isRedacted(s)) return null;
  return s!.length > MAX_CONTENT ? `${s!.slice(0, MAX_CONTENT)}…` : s;
}

function bool(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return null;
}

/** The emitter, from the event prefix or the resource's service.name. */
export function sourceOf(r: OtelRecord): CodingSessionSource {
  const svc = (str(r.resource['service.name']) ?? '').toLowerCase().replace(/[-\s]/g, '_');
  if (r.name.startsWith('claude_code.') || svc.startsWith('claude_code')) return 'claude_code';
  if (r.name.startsWith('codex.') || svc.startsWith('codex')) return 'codex';
  const known = CODING_SESSION_SOURCES.find((s) => s === svc || svc.startsWith(`${s}_`));
  return known ?? 'other';
}

/** Event name without the emitter prefix: "claude_code.tool_result" and "tool_result" are the same. */
export function shortName(r: OtelRecord): string {
  const named = r.name !== '' ? r.name : (r.body ?? '');
  return named.replace(/^(?:claude_code|codex|gemini_cli|copilot)\./, '');
}

function sessionId(a: Attrs, res: Attrs): string | null {
  return str(a['session.id']) ?? str(a['conversation.id']) ?? str(a['gen_ai.conversation.id']) ?? str(res['session.id']) ?? null;
}

const KEY_PREFIX: Partial<Record<CodingSessionSource, string>> = { claude_code: 'claude', codex: 'codex' };

/** The same key the hook or disk adapter would use, so the two captures meet. */
export function sessionKey(source: CodingSessionSource, id: string): string {
  return `${KEY_PREFIX[source] ?? source}:${id}`;
}

export function projectOf(a: Attrs, res: Attrs, fallback: string | null): string | null {
  const explicit = str(res['watchtower.project']) ?? str(a['watchtower.project']) ?? fallback;
  if (explicit !== null) return explicit.slice(0, 200);
  const repo = str(a['vcs.repository.name']) ?? str(res['vcs.repository.name']);
  if (repo !== null) return repo.slice(0, 200);
  const paths = a['workspace.host_paths'];
  const first = Array.isArray(paths) ? str(paths[0]) : str(paths);
  if (first !== null) {
    const base = first.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
    if (base !== '') return base.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 200);
  }
  return null;
}

/** One record to zero or more messages. Pure. */
export function toMessages(r: OtelRecord, opts: { project?: string | null; genai?: boolean } = {}): OtelMessage[] {
  const a = r.attrs;
  const id = sessionId(a, r.resource);
  if (id === null) return [];
  const source = sourceOf(r);
  const base = {
    session_key: sessionKey(source, id),
    source,
    project_slug: projectOf(a, r.resource, opts.project ?? null),
    model: str(a.model) ?? str(a['gen_ai.request.model']) ?? str(a['gen_ai.response.model']),
    at: str(a['event.timestamp']) ?? r.at,
  };
  const name = shortName(r);
  const out: OtelMessage[] = [];
  const push = (role: OtelMessage['role'], text: string | null, tool: string | null = null) => {
    if (text !== null) out.push({ ...base, role, content: text, tool_name: tool });
  };

  if (r.kind === 'log') {
    if (name === 'user_prompt') push('user', content(a.prompt_text ?? a.prompt));
    else if (name === 'assistant_response' || name === 'agent_response') push('assistant', content(a.response));
    else if (name === 'tool_result') {
      const tool = str(a.tool_name) ?? 'tool';
      const input = content(a.tool_input ?? a.arguments ?? a.tool_parameters);
      const ok = bool(a.success);
      if (input !== null) push('tool', input, tool);
      if (ok === false) push('tool_error', content(a.error) ?? content(a.output) ?? (str(a.error_type) !== null ? `${str(a.error_type)}` : null) ?? `${tool} failed`, tool);
    } else if (base.model !== null && (name === 'api_request' || name === 'conversation_starts')) {
      out.push({ ...base, role: 'meta', content: '', tool_name: null });
    }
    return out;
  }

  // Spans.
  if (r.name === 'claude_code.tool.execution' || r.name === 'claude_code.tool') {
    const tool = str(a.tool_name) ?? 'tool';
    const input = content(a.full_command ?? a.tool_input);
    if (r.name === 'claude_code.tool' && input !== null) push('tool', input, tool);
    if (r.name === 'claude_code.tool.execution' && (bool(a.success) === false || r.status_code === 2)) push('tool_error', content(a.error) ?? content(r.status_message) ?? str(a.error_class) ?? `${tool} failed`, tool);
    return out;
  }
  if (opts.genai === true && (str(a['gen_ai.operation.name']) === 'execute_tool' || r.name.startsWith('execute_tool'))) {
    const tool = str(a['gen_ai.tool.name']) ?? 'tool';
    push('tool', content(a['gen_ai.tool.call.arguments']), tool);
    if (r.status_code === 2 || str(a['error.type']) !== null) push('tool_error', content(r.status_message) ?? content(a['gen_ai.tool.call.result']) ?? str(a['error.type']) ?? `${tool} failed`, tool);
  }
  return out;
}

/** The session's model: the last one any record named. */
export function lastModel(ms: OtelMessage[]): string | null {
  for (let i = ms.length - 1; i >= 0; i--) if (ms[i]!.model !== null) return ms[i]!.model;
  return null;
}
