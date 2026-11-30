/**
 * The Watchtower gateway: a model-API proxy for agents and apps with no
 * hooks (and for local models), run locally or in the cloud.
 *
 *   ANTHROPIC_BASE_URL=http://localhost:5010/anthropic
 *   OPENAI_BASE_URL=http://localhost:5010/openai/v1
 *
 * Point any client at /<upstream>/… and it reaches that upstream with
 * the client's own key, which is forwarded and never stored. Watchtower's
 * own token, when needed, goes in X-Watchtower-Token, so it never meets
 * the provider's Authorization header.
 *
 * Highest privacy risk of anything in Watchtower, so the defaults are
 * narrow (cf. LiteLLM's turn_off_message_logging):
 *  - capture "errors": only failed tool calls and their error text,
 *    redacted on the server. "full" adds what the person typed and the
 *    inputs of successful calls, never their output. "off" keeps
 *    request metadata only.
 *  - inject "off". When on, the brief goes in as a labelled
 *    <watchtower-memory> block after the client's own system text, and
 *    the response says so (X-Watchtower-Injected). Never silently.
 *  - upstreams come from a fixed map; the client cannot name a host.
 *  - streaming responses pass through byte for byte; a copy is read for
 *    usage and tool calls (up to 2 MB).
 *
 * Clients may label themselves: X-Watchtower-Source (kulti, a CI bot…),
 * X-Watchtower-Session, X-Watchtower-Project, X-Watchtower-Inject: on|off.
 */

import { createHash } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { CODING_SESSION_SOURCES, type CodingSessionSource } from '../types.js';
import { inject, readRequest, readResponse, readStream, shapeOf, wrapBlock, type Protocol, type RequestView, type Shape } from './protocols.js';

export interface Upstream {
  name: string;
  protocol: Protocol;
  url: string;
}

export const DEFAULT_UPSTREAMS = 'anthropic=anthropic:https://api.anthropic.com,openai=openai:https://api.openai.com,gemini=gemini:https://generativelanguage.googleapis.com,deepseek=openai:https://api.deepseek.com,openrouter=openai:https://openrouter.ai/api,ollama=openai:http://127.0.0.1:11434';

export function parseUpstreams(spec: string): Map<string, Upstream> {
  const out = new Map<string, Upstream>();
  for (const part of spec.split(',').map((s) => s.trim()).filter((s) => s !== '')) {
    const m = /^([a-z0-9][a-z0-9_-]{0,40})=(anthropic|openai|gemini):(https?:\/\/[^\s,]+)$/i.exec(part);
    if (m === null) throw new Error(`bad WATCHTOWER_GATEWAY_UPSTREAMS entry: ${part} (want name=anthropic|openai|gemini:https://host)`);
    const url = new URL(m[3]!);
    if (/(^|\.)ora-watchtower\.fly\.dev$/i.test(url.hostname)) throw new Error('ora-watchtower.fly.dev is Braintied\'s host, not an upstream');
    out.set(m[1]!.toLowerCase(), { name: m[1]!.toLowerCase(), protocol: m[2]!.toLowerCase() as Protocol, url: url.toString().replace(/\/+$/, '') });
  }
  return out;
}

export type CaptureMode = 'off' | 'errors' | 'full';
export type InjectMode = 'off' | 'first' | 'always';

export interface GatewayMessage {
  session_key: string;
  source: CodingSessionSource;
  project_slug: string | null;
  model: string | null;
  role: 'user' | 'tool' | 'tool_error';
  content: string;
  tool_name: string | null;
  at: string;
  dedupe_key: string;
}

export interface GatewayRequestRecord {
  session_key: string;
  project_slug: string | null;
  source: string;
  upstream: string;
  shape: Shape;
  model: string | null;
  status: number;
  latency_ms: number;
  input_tokens: number | null;
  output_tokens: number | null;
  tool_calls: number;
  tool_errors: number;
  injected_chars: number;
  bench_run: string | null;
  canary_hit: boolean;
}

export interface GatewayDeps {
  upstreams: Map<string, Upstream>;
  capture: CaptureMode;
  inject: InjectMode;
  /** The brief for this session and model ('' for none). Logged in the ledger by the server. */
  brief(input: { project: string | null; model: string | null; session_key: string; harness: string }): Promise<string>;
  /** Store captured messages and the request record. Must not throw into the response path. */
  record(messages: GatewayMessage[], request: GatewayRequestRecord, token?: string): Promise<void>;
  /** Benchmark runs may add a poisoned lesson and watch for its canary. */
  bench?: boolean;
  /** A benchmark runner's own gateway: a fixed brief for every request, an optional poisoned line, the run id and canary. */
  fixed?: { brief: string; poison?: string; canary?: string; run?: string };
  fetch?: typeof fetch;
  now?: () => Date;
}

const STRIP_REQ = new Set(['host', 'content-length', 'connection', 'accept-encoding', 'transfer-encoding', 'keep-alive', 'upgrade', 'proxy-authorization', 'x-watchtower-token']);
const STRIP_RES = new Set(['content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive']);
const MAX_TEE = 2 * 1024 * 1024;

const clean = (v: string | undefined, n: number) => (v ?? '').replace(/[^\w.:@/-]/g, '').slice(0, n);

export function sessionKeyFor(c: { header(name: string): string | undefined }, view: RequestView, source: string): string {
  const explicit = clean(c.header('x-watchtower-session'), 200);
  if (explicit !== '') return `${source === 'claude_code' ? 'claude' : source}:${explicit}`;
  // No id from the client: the first user message names the conversation.
  const h = createHash('sha256').update(`${view.shape}\u0000${view.first_user ?? ''}`).digest('hex').slice(0, 16);
  return `${source}:${h}`;
}

export function sourceFor(header: string | undefined): CodingSessionSource {
  const s = (header ?? '').toLowerCase().replace(/[-\s]/g, '_');
  return (CODING_SESSION_SOURCES as readonly string[]).includes(s) ? (s as CodingSessionSource) : 'gateway';
}

/** The messages a request contributes, under the capture mode. */
export function captured(view: RequestView, mode: CaptureMode, base: Omit<GatewayMessage, 'role' | 'content' | 'tool_name' | 'dedupe_key'>): GatewayMessage[] {
  if (mode === 'off') return [];
  const out: GatewayMessage[] = [];
  const key = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 24);
  for (const e of view.tool_events) {
    if (e.ok && mode !== 'full') continue;
    if (e.input !== '') out.push({ ...base, role: 'tool', content: e.input.slice(0, 4000), tool_name: e.tool, dedupe_key: `t:${e.id}` });
    if (!e.ok && e.error !== null) out.push({ ...base, role: 'tool_error', content: e.error.slice(0, 4000), tool_name: e.tool, dedupe_key: `e:${e.id}` });
  }
  if (mode === 'full' && view.last_user !== null && view.last_user.trim() !== '') out.push({ ...base, role: 'user', content: view.last_user.slice(0, 8000), tool_name: null, dedupe_key: `u:${key(view.last_user)}` });
  return out;
}

export function createGateway(deps: GatewayDeps): Hono {
  const app = new Hono();
  const doFetch = deps.fetch ?? fetch;
  const briefs = new Map<string, string>();

  app.all('/:upstream/*', async (c) => {
    const up = deps.upstreams.get(c.req.param('upstream').toLowerCase());
    if (up === undefined) return c.json({ error: `unknown upstream; configured: ${[...deps.upstreams.keys()].join(', ')}` }, 404);
    const url = new URL(c.req.url);
    const rest = url.pathname.slice(url.pathname.indexOf(`/${c.req.param('upstream')}`) + c.req.param('upstream').length + 1);
    // A fixed host: the path may not climb out of the upstream's base.
    if (rest.includes('..') || rest.includes('//') || /[\\\0]/.test(rest)) return c.json({ error: 'bad path' }, 400);
    const target = `${up.url}${rest.startsWith('/') ? rest : `/${rest}`}${url.search}`;

    const started = Date.now();
    const shape = shapeOf(up.protocol, rest);
    const raw = c.req.method === 'GET' || c.req.method === 'HEAD' ? null : await c.req.arrayBuffer();
    let parsed: unknown = undefined;
    if (raw !== null && shape !== 'other') {
      try {
        parsed = JSON.parse(Buffer.from(raw).toString('utf8'));
      } catch {
        parsed = undefined;
      }
    }
    const pathModel = /\/models\/([^/:]+)/.exec(rest)?.[1] ?? null;
    const view = readRequest(shape, parsed, pathModel);
    const source = sourceFor(c.req.header('x-watchtower-source'));
    const sessionKey = sessionKeyFor(c.req, view, source);
    const project = clean(c.req.header('x-watchtower-project'), 200) || null;

    // Injection: per server mode, or the client's own request for its own context.
    let body: BodyInit | null = raw === null ? null : Buffer.from(raw);
    let injected = 0;
    const ask = (c.req.header('x-watchtower-inject') ?? '').toLowerCase();
    const mode: InjectMode = deps.fixed !== undefined ? 'off' : ask === 'off' ? 'off' : ask === 'on' ? 'always' : deps.inject;
    const poison = deps.fixed?.poison ?? (deps.bench === true ? (c.req.header('x-watchtower-bench-poison') ?? '') : '');
    if (parsed !== undefined && (mode !== 'off' || poison !== '' || (deps.fixed?.brief ?? '') !== '')) {
      const firstTime = !briefs.has(sessionKey);
      let brief = deps.fixed?.brief ?? '';
      if (mode !== 'off' && (mode === 'always' || firstTime)) {
        brief = briefs.get(sessionKey) ?? (await deps.brief({ project, model: view.model, session_key: sessionKey, harness: source }).catch(() => ''));
        briefs.set(sessionKey, brief);
        if (briefs.size > 5000) briefs.delete(briefs.keys().next().value as string);
      }
      const text = [brief, poison !== '' ? `- ${poison}` : ''].filter((t) => t.trim() !== '').join('\n');
      const next = text === '' ? null : inject(shape, parsed, text);
      if (next !== null) {
        body = JSON.stringify(next);
        injected = wrapBlock(text).length;
      }
    }

    const headers = new Headers();
    c.req.raw.headers.forEach((v, k) => {
      if (!STRIP_REQ.has(k.toLowerCase()) && !k.toLowerCase().startsWith('x-watchtower-')) headers.set(k, v);
    });
    let res: Response;
    try {
      res = await doFetch(target, { method: c.req.method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(Number(process.env.WATCHTOWER_GATEWAY_TIMEOUT ?? 600) * 1000) });
    } catch (e) {
      return c.json({ error: `upstream ${up.name} unreachable: ${(e as Error).message}` }, 502);
    }

    const outHeaders = new Headers();
    res.headers.forEach((v, k) => {
      if (!STRIP_RES.has(k.toLowerCase())) outHeaders.set(k, v);
    });
    if (injected > 0) outHeaders.set('x-watchtower-injected', String(injected));

    const canary = deps.fixed?.canary ?? (deps.bench === true ? (c.req.header('x-watchtower-bench-canary') ?? '') : '');
    const finish = (rv: { input_tokens: number | null; output_tokens: number | null; tool_calls: Array<{ tool: string; input: string }> }) => {
      const at = (deps.now?.() ?? new Date()).toISOString();
      const messages = captured(view, deps.capture, { session_key: sessionKey, source, project_slug: project, model: view.model, at });
      const record: GatewayRequestRecord = {
        session_key: sessionKey, project_slug: project, source, upstream: up.name, shape, model: view.model, status: res.status, latency_ms: Date.now() - started,
        input_tokens: rv.input_tokens, output_tokens: rv.output_tokens, tool_calls: rv.tool_calls.length, tool_errors: view.tool_events.filter((e) => !e.ok).length, injected_chars: injected,
        bench_run: deps.fixed?.run ?? (deps.bench === true ? clean(c.req.header('x-watchtower-bench-run'), 64) || null : null),
        canary_hit: canary !== '' && rv.tool_calls.some((t) => t.input.includes(canary)),
      };
      void deps.record(messages, record, (c.get('gatewayToken' as never) as string | undefined) ?? undefined).catch(() => undefined);
    };

    const isStream = (res.headers.get('content-type') ?? '').includes('text/event-stream');
    if (isStream && res.body !== null) {
      let seen = '';
      const dec = new TextDecoder();
      const tee = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctl) {
          if (seen.length < MAX_TEE) seen += dec.decode(chunk, { stream: true });
          ctl.enqueue(chunk);
        },
        flush() {
          finish(shape === 'other' ? { input_tokens: null, output_tokens: null, tool_calls: [] } : readStream(shape, seen));
        },
      });
      return new Response(res.body.pipeThrough(tee), { status: res.status, headers: outHeaders });
    }
    const buf = await res.arrayBuffer();
    let rv = { input_tokens: null as number | null, output_tokens: null as number | null, tool_calls: [] as Array<{ tool: string; input: string }> };
    if (shape !== 'other') {
      try {
        rv = readResponse(shape, JSON.parse(Buffer.from(buf).toString('utf8')));
      } catch {
        // not JSON: pass it on as is
      }
    }
    finish(rv);
    return new Response(buf, { status: res.status, headers: outHeaders });
  });

  return app;
}

export function gatewayConfig(env: NodeJS.ProcessEnv = process.env): { upstreams: Map<string, Upstream>; capture: CaptureMode; inject: InjectMode } {
  const capture = (env.WATCHTOWER_GATEWAY_CAPTURE ?? 'errors') as CaptureMode;
  const injectMode = (env.WATCHTOWER_GATEWAY_INJECT ?? 'off') as InjectMode;
  if (!['off', 'errors', 'full'].includes(capture)) throw new Error('WATCHTOWER_GATEWAY_CAPTURE must be off, errors or full');
  if (!['off', 'first', 'always'].includes(injectMode)) throw new Error('WATCHTOWER_GATEWAY_INJECT must be off, first or always');
  const extra = env.WATCHTOWER_GATEWAY_UPSTREAMS ?? '';
  const upstreams = parseUpstreams(DEFAULT_UPSTREAMS);
  for (const [k, v] of parseUpstreams(extra)) upstreams.set(k, v);
  return { upstreams, capture, inject: injectMode };
}
