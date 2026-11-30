#!/usr/bin/env node
/**
 * `watchtower`: the command line for your Watchtower server.
 *
 *   watchtower sync            post new sessions from Codex, Cursor, OpenCode,
 *                              Grok and your terminal (shell integration)
 *   watchtower import FILE     import a chat export (claude.ai, ChatGPT, DeepSeek, …)
 *   watchtower brief           what past sessions on this repo learned
 *   watchtower history [Q]     search everything said and done, by category
 *   watchtower stats           counts for this repo, or everything
 *   watchtower digest          what happened this week: solved, struggles, ideas, plans
 *   watchtower export-rules    promote lessons into CLAUDE.md / AGENTS.md / Cursor rules
 *   watchtower forget KEY      delete a session and what was learned only from it
 *   watchtower install-shell   record terminal commands (Ghostty, iTerm, any terminal)
 *   watchtower doctor          check the setup end to end
 *
 * Env: WATCHTOWER_URL (default http://localhost:5003), WATCHTOWER_API_TOKEN.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, copyFileSync, chmodSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeRulesBlock, RulesBlockError } from '../brain/rules.js';
import { planExport, singleTarget } from './export.js';
import { staleLessons, trackedFiles } from './stale.js';
import { discoverMemory, toLesson } from '../native/claude-memory.js';
import { GENERATED_MARKER, renderSkillFile, SKILL_DIRS } from '../brain/skills.js';
import { formatGuardOutput, formatHookOutput, HOOK_EVENTS, normalizeHookInput, PRE_COMPACT_NOTE, type HookEvent } from './hook.js';
import { renderDigest } from '../brain/digest.js';
import { renderHandoff, shortId } from '../brain/handoff.js';
import { pamJsonSchema, renderExposure } from '../brain/ledger.js';
import { TURN_CATEGORIES } from '../brain/classify.js';
import { detectSource, parseExport, toPayloads, type ImportSource } from '../importers.js';
import { httpBrain } from '../mcp/client.js';
import { cwdIsRepo, resolveProjectSlug } from '../project-slug.js';
import { ADAPTERS } from '../session-adapters.js';
import { CODING_SESSION_SOURCES, DEFAULT_WATCHTOWER_URL, type SessionPayload } from '../types.js';
import { WATCHTOWER_VERSION } from '../version.js';
import { loadState, saveState } from './state.js';
import { readSpool, spoolPath, spoolToPayloads, trimSpool } from './terminal.js';

const BASE = (process.env.WATCHTOWER_URL ?? (process.env.WATCHTOWER_SESSION_WEBHOOK_URL?.replace(/\/webhooks\/.*$/, '') || DEFAULT_WATCHTOWER_URL)).replace(/\/+$/, '');
const TOKEN = process.env.WATCHTOWER_API_TOKEN;

// ─── args ────────────────────────────────────────────────────────────────────

interface Args {
  _: string[];
  flags: Record<string, string | boolean>;
}

export function parseArgs(argv: string[]): Args {
  const out: Args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2) as [string, string | undefined];
      if (v !== undefined) out.flags[k] = v;
      else if (argv[i + 1] !== undefined && !(argv[i + 1] ?? '').startsWith('--')) out.flags[k] = argv[++i] ?? '';
      else out.flags[k] = true;
    } else out._.push(a);
  }
  return out;
}

const flag = (a: Args, k: string): string | undefined => (typeof a.flags[k] === 'string' ? (a.flags[k] as string) : undefined);
const has = (a: Args, k: string): boolean => a.flags[k] !== undefined && a.flags[k] !== false;

/** "30d", "12h", "2026-11-01" -> epoch ms. */
export function parseSince(v: string | undefined, fallbackMs: number): number {
  if (v === undefined) return fallbackMs;
  const m = /^(\d+)([smhdw])$/.exec(v);
  if (m !== null) {
    const unit = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[m[2] as 's' | 'm' | 'h' | 'd' | 'w'];
    return Date.now() - Number(m[1]) * unit;
  }
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new Error(`--since ${v}: use 30d, 12h, or a date`);
  return t;
}

function die(msg: string): never {
  process.stderr.write(`watchtower: ${msg}\n`);
  process.exit(1);
}

// ─── posting ─────────────────────────────────────────────────────────────────

function headers(): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (TOKEN !== undefined && TOKEN !== '') h.Authorization = `Bearer ${TOKEN}`;
  return h;
}

/** Resolve the project the way the hooks do, then POST. */
export async function postSession(p: SessionPayload): Promise<{ lessons?: number; turns?: number }> {
  const payload: Record<string, unknown> = { ...p };
  delete payload.mentioned_paths;
  if (p.cwd !== undefined && p.cwd !== '' && existsSync(p.cwd)) {
    const slug = resolveProjectSlug(p.cwd, process.env);
    if (slug !== undefined) payload.project_slug = slug;
    payload.cwd_is_repo = cwdIsRepo(p.cwd, process.env);
  }
  if (/ora-watchtower\.(fly\.dev|internal)/i.test(BASE)) die('refusing to post to Braintied production. Point WATCHTOWER_URL at your own server.');
  const res = await fetch(`${BASE}/webhooks/session`, { method: 'POST', headers: headers(), body: JSON.stringify(payload), signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`POST ${p.session_key}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as { lessons?: number; turns?: number };
}

// ─── commands ────────────────────────────────────────────────────────────────

async function cmdSync(a: Args): Promise<void> {
  const dry = has(a, 'dry-run');
  const only = flag(a, 'only')?.split(',').map((s) => s.trim());
  const state = loadState();
  let posted = 0;
  let failed = 0;
  let lessons = 0;

  for (const adapter of ADAPTERS) {
    if (adapter.postsSession === false) continue; // Claude Code rows belong to its hooks
    if (only !== undefined && !only.includes(adapter.id)) continue;
    if (!adapter.detect()) continue;
    const since = parseSince(flag(a, 'since'), (state.lastRunMs[adapter.id] ?? Date.now() - 30 * 864e5) - 36e5);
    const found = adapter.discover(since);
    let n = 0;
    for (const file of found) {
      const key = `${adapter.id}:${String(file['path'] ?? JSON.stringify(file))}`;
      if ((state.sent[key] ?? 0) >= file.mtimeMs && !has(a, 'force')) continue;
      try {
        const payload = await adapter.parse(file);
        if (payload === null) continue;
        if (dry) {
          process.stdout.write(`would post ${payload.session_key} (${payload.messages.length} messages)\n`);
        } else {
          const r = await postSession(payload);
          lessons += r.lessons ?? 0;
          state.sent[key] = file.mtimeMs;
          posted++;
        }
        n++;
      } catch (err) {
        failed++;
        process.stderr.write(`watchtower: ${adapter.id} ${String(file['path'] ?? '')}: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    if (!dry) state.lastRunMs[adapter.id] = Date.now();
    if (n > 0 || found.length > 0) process.stdout.write(`${adapter.id}: ${n} session(s)${dry ? ' (dry run)' : ''}\n`);
  }

  // Claude Code auto memory: read as untrusted input, never written.
  if (only === undefined || only.includes('claude-memory')) {
    let n = 0;
    for (const mem of discoverMemory()) {
      const project = mem.cwd !== null && existsSync(mem.cwd) ? (resolveProjectSlug(mem.cwd, process.env) ?? null) : mem.cwd !== null ? path.basename(mem.cwd) : null;
      if (project === null) continue;
      for (const note of mem.notes) {
        const lesson = toLesson(note);
        if (lesson === null) continue;
        const key = `claude-memory:${note.file}`;
        const mtime = statSync(note.file).mtimeMs;
        if ((state.sent[key] ?? 0) >= mtime && !has(a, 'force')) continue;
        if (dry) {
          process.stdout.write(`would import ${lesson.kind}: ${lesson.title.slice(0, 80)} (${project})\n`);
          n++;
          continue;
        }
        try {
          await httpBrain(BASE, TOKEN).addLesson({ project, kind: lesson.kind, title: lesson.title, origin: 'native' });
          state.sent[key] = mtime;
          n++;
        } catch (err) {
          // An injection-shaped note is refused by the server; that is the point.
          process.stderr.write(`watchtower: claude-memory ${note.file}: ${err instanceof Error ? err.message : String(err)}\n`);
        }
      }
    }
    if (n > 0) process.stdout.write(`claude-memory: ${n} note(s)${dry ? ' (dry run)' : ''}\n`);
  }

  if (only === undefined || only.includes('terminal')) {
    const spool = spoolPath();
    const lines = readSpool(spool);
    if (lines.length > 0) {
      const slugCache = new Map<string, string | null>();
      const project = (cwd: string) => {
        if (!slugCache.has(cwd)) slugCache.set(cwd, cwd !== '' && existsSync(cwd) && cwdIsRepo(cwd, process.env) ? (resolveProjectSlug(cwd, process.env) ?? null) : null);
        return slugCache.get(cwd) ?? null;
      };
      let n = 0;
      for (const p of spoolToPayloads(lines, project, hostname())) {
        const lastTs = Date.parse(p.session_ended_at ?? '') || 0;
        if ((state.sent[p.session_key] ?? 0) >= lastTs && !has(a, 'force')) continue;
        if (dry) {
          process.stdout.write(`would post ${p.session_key} (${p.messages.length} messages)\n`);
          n++;
          continue;
        }
        try {
          // cwd is already resolved per group; do not let postSession re-resolve it to a different repo.
          const r = await postSession({ ...p, cwd: undefined });
          lessons += r.lessons ?? 0;
          state.sent[p.session_key] = lastTs;
          posted++;
          n++;
        } catch (err) {
          failed++;
          process.stderr.write(`watchtower: terminal ${p.session_key}: ${err instanceof Error ? err.message : String(err)}\n`);
        }
      }
      process.stdout.write(`terminal: ${n} session(s)${dry ? ' (dry run)' : ''}\n`);
      if (!dry && failed === 0) trimSpool(spool, Number(process.env.WATCHTOWER_TERMINAL_KEEP_DAYS ?? 7));
    }
  }

  if (!dry) saveState(state);
  process.stdout.write(`posted ${posted}, ${lessons} lesson(s) recorded${failed > 0 ? `, ${failed} failed` : ''}\n`);
  if (failed > 0) process.exitCode = 1;
}

async function cmdImport(a: Args): Promise<void> {
  const file = a._[1];
  if (file === undefined) die('usage: watchtower import FILE [--source auto|claude_ai|chatgpt|deepseek|import] [--project NAME] [--dry-run]');
  if (!existsSync(file)) die(`${file}: no such file`);
  if (statSync(file).size > 2_000_000_000) die(`${file}: larger than 2 GB; split it first`);
  const text = readFileSync(file, 'utf8');
  const wanted = flag(a, 'source') ?? 'auto';
  const valid = ['auto', 'claude_ai', 'chatgpt', 'deepseek', 'import'];
  if (!valid.includes(wanted)) die(`--source must be one of ${valid.join(', ')}`);
  const source = (wanted === 'auto' ? detectSource(text) : wanted) as ImportSource;
  const conversations = parseExport(text);
  const payloads = toPayloads(conversations, source, flag(a, 'project') ?? null);
  process.stdout.write(`${file}: ${payloads.length} conversation(s), read as ${source}\n`);
  if (has(a, 'dry-run')) {
    for (const p of payloads.slice(0, 20)) process.stdout.write(`  ${p.session_key}  ${p.messages.length} messages  ${String(p.metadata?.title ?? '')}\n`);
    if (payloads.length > 20) process.stdout.write(`  … and ${payloads.length - 20} more\n`);
    return;
  }
  let lessons = 0;
  let turns = 0;
  let done = 0;
  for (const p of payloads) {
    const r = await postSession(p);
    lessons += r.lessons ?? 0;
    turns += r.turns ?? 0;
    done++;
    if (done % 50 === 0) process.stdout.write(`  ${done}/${payloads.length}\n`);
  }
  process.stdout.write(`imported ${done} conversation(s): ${turns} turn(s), ${lessons} lesson(s)\n`);
}

function currentProject(a: Args): string | null {
  const explicit = flag(a, 'project');
  if (explicit !== undefined) return explicit === 'all' ? null : explicit;
  return resolveProjectSlug(process.cwd(), process.env) ?? null;
}

async function cmdBrief(a: Args): Promise<void> {
  const api = httpBrain(BASE, TOKEN);
  const query = flag(a, 'q') ?? (a._.slice(1).join(' ') || null);
  const md = await api.brief({ project: currentProject(a), query, reason: query !== null ? 'query' : 'startup' });
  process.stdout.write(md === '' ? 'Nothing learned for this project yet.\n' : `${md}\n`);
}

async function cmdHistory(a: Args): Promise<void> {
  const api = httpBrain(BASE, TOKEN);
  const category = flag(a, 'category');
  if (category !== undefined && !(TURN_CATEGORIES as readonly string[]).includes(category)) die(`--category must be one of ${TURN_CATEGORIES.join(', ')}`);
  const since = flag(a, 'since');
  const hits = await api.searchTurns({
    query: a._.slice(1).join(' ') || null,
    category: (category as (typeof TURN_CATEGORIES)[number] | undefined) ?? null,
    role: (flag(a, 'role') as 'user' | 'agent' | undefined) ?? null,
    project: flag(a, 'project') ?? null,
    since: since !== undefined ? new Date(parseSince(since, 0)).toISOString() : null,
    limit: Number(flag(a, 'limit') ?? 30),
  });
  if (has(a, 'json')) {
    process.stdout.write(`${JSON.stringify(hits, null, 2)}\n`);
    return;
  }
  if (hits.length === 0) {
    process.stdout.write('Nothing matched.\n');
    return;
  }
  for (const h of hits) {
    const when = h.occurred_at.slice(0, 16).replace('T', ' ');
    process.stdout.write(`${when}  ${h.category.padEnd(8)}  ${(h.source + (h.project_slug !== null ? `/${h.project_slug}` : '')).padEnd(24)}  ${h.text.replace(/\s+/g, ' ').slice(0, 140)}\n`);
  }
}

async function cmdDigest(a: Args): Promise<void> {
  const api = httpBrain(BASE, TOKEN);
  const project = flag(a, 'project') ?? null;
  const d = await api.digest(project === 'all' ? null : project, Number(flag(a, 'days') ?? 7));
  process.stdout.write(has(a, 'json') ? `${JSON.stringify(d, null, 2)}\n` : `${renderDigest(d)}\n`);
}

async function cmdGating(a: Args): Promise<void> {
  const api = httpBrain(BASE, TOKEN);
  if (a._[1] === 'set') {
    const [, , lessonClass, model, harness, state] = a._;
    if (lessonClass === undefined || model === undefined || harness === undefined || state === undefined) {
      die('usage: watchtower gating set CLASS MODEL HARNESS pilot|on|index_only|off [--presentation full|index] [--holdout 0.15]  (use * for any)');
    }
    const p = await api.setProfile({
      lesson_class: lessonClass,
      model,
      harness,
      state: state as 'pilot' | 'on' | 'index_only' | 'off',
      presentation: flag(a, 'presentation') as 'full' | 'index' | undefined,
      holdout: flag(a, 'holdout') !== undefined ? Number(flag(a, 'holdout')) : undefined,
    });
    process.stdout.write(`${p.lesson_class} / ${p.model} / ${p.harness}: ${p.state} (${p.presentation}, holdout ${p.holdout})\n`);
    return;
  }
  const report = await api.gatingReport(Number(flag(a, 'days') ?? 90));
  if (has(a, 'json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  if (report.decisions.length === 0) {
    process.stdout.write('No injections logged yet. Sessions with a SessionStart brief start the measurement.\n');
  }
  const pct = (v: number | null) => (v === null ? '  -  ' : `${(v * 100).toFixed(1).padStart(5)}%`);
  for (const d of report.decisions) {
    process.stdout.write(
      `${d.lesson_class.padEnd(14)} ${d.model.padEnd(28)} ${d.harness.padEnd(12)} shown ${String(d.on.exposed).padStart(4)} recur ${pct(d.on.recurrence)} | withheld ${String(d.off.exposed).padStart(4)} recur ${pct(d.off.recurrence)}  -> ${d.suggestion}\n    ${d.reason}\n`,
    );
  }
  const changes = report.decisions.filter((d) => d.suggestion !== 'keep');
  if (has(a, 'apply')) {
    for (const d of changes) {
      await api.setProfile({ lesson_class: d.lesson_class, model: d.model, harness: d.harness, state: d.suggestion as 'on' | 'index_only', presentation: d.suggestion === 'index_only' ? 'index' : 'full', holdout: 0.05, note: d.reason.slice(0, 500) });
      process.stdout.write(`applied: ${d.lesson_class} / ${d.model} / ${d.harness} -> ${d.suggestion}\n`);
    }
  } else if (changes.length > 0) {
    process.stdout.write(`\n${changes.length} suggestion(s). Review, then: watchtower gating --apply\n`);
  }
}

function harnessSource(h: string): string {
  if (h === 'claude' || h === 'claude-code' || h === 'claude_code') return 'claude_code';
  return (CODING_SESSION_SOURCES as readonly string[]).includes(h) ? h : 'other';
}

async function cmdHook(a: Args): Promise<void> {
  const event = a._[1] as HookEvent | undefined;
  if (event === undefined || !(HOOK_EVENTS as readonly string[]).includes(event)) {
    die(`usage: watchtower hook ${HOOK_EVENTS.join('|')} --harness NAME [--format claude|text]   (reads the harness's hook JSON on stdin)`);
  }
  const harness = (flag(a, 'harness') ?? 'other').toLowerCase();
  const format = flag(a, 'format') === 'text' ? 'text' : 'claude';
  let raw: unknown = {};
  try {
    const input = process.stdin.isTTY ? '' : readFileSync(0, 'utf8');
    raw = input.trim() === '' ? {} : JSON.parse(input);
  } catch {
    raw = {};
  }
  if (event === 'pre-compact') {
    process.stdout.write(formatHookOutput(event, PRE_COMPACT_NOTE, format));
    return;
  }
  const h = normalizeHookInput(raw);
  const cwd = h.cwd ?? process.cwd();
  const project = existsSync(cwd) ? (resolveProjectSlug(cwd, process.env) ?? null) : path.basename(cwd);
  const source = harnessSource(harness);
  const sessionKey = h.session_id !== null ? `${source === 'claude_code' ? 'claude' : source}:${h.session_id}` : null;
  const api = httpBrain(BASE, TOKEN);
  const withTimeout = <T,>(p: Promise<T>) => Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), Number(process.env.WATCHTOWER_RECALL_TIMEOUT ?? 3) * 1000))]);
  try {
    let context = '';
    if (event === 'session-start') {
      if (sessionKey === null) return;
      const res = await withTimeout(
        fetch(`${BASE}/webhooks/session-start`, {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({ session_key: sessionKey, source, project_slug: project ?? undefined, directory: cwd, started_at: new Date().toISOString(), recall: process.env.WATCHTOWER_RECALL !== '0', reason: h.reason ?? 'startup', model: h.model ?? undefined }),
        }).then((r) => r.json() as Promise<{ brief?: string }>),
      );
      context = res.brief ?? '';
    } else if (event === 'prompt') {
      if (h.prompt === null || h.prompt.length < 20) return;
      context = await withTimeout(api.brief({ project, query: h.prompt.slice(0, 2000), reason: 'prompt', limit: 5, max_chars: 2500, session_key: sessionKey, model: h.model, harness: source }));
    } else if (event === 'subagent-start') {
      context = await withTimeout(api.brief({ project, reason: 'subagent', limit: 6, max_chars: 2500, session_key: sessionKey, model: h.model, harness: source, agent_type: h.agent_type }));
    } else if (event === 'pre-tool') {
      if (h.tool === null) return;
      const bypass = process.env.WATCHTOWER_GUARDS === 'off';
      // A guard must answer fast or not at all: fail open.
      const t = Number(process.env.WATCHTOWER_GUARD_TIMEOUT ?? 1.5) * 1000;
      const d = await Promise.race([
        api.preTool({ project, session_key: sessionKey, tool: h.tool, input: h.tool_input_raw ?? h.tool_input, model: h.model, harness: source, bypass }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), t)),
      ]);
      const out = formatGuardOutput(bypass ? 'allow' : d.decision, d.reason, format);
      if (out.stdout !== '') process.stdout.write(out.stdout);
      if (out.stderr !== '') process.stderr.write(out.stderr);
      if (out.exit !== 0) process.exitCode = out.exit;
      return;
    } else if (event === 'tool-failure') {
      if (h.error === null) return;
      const r = await withTimeout(api.toolFailure({ project, session_key: sessionKey, model: h.model, harness: source, tool: h.tool, input: h.tool_input, error: h.error }));
      context = r.text;
    }
    process.stdout.write(formatHookOutput(event, context, format));
  } catch {
    // A slow or absent server must never break the harness.
  }
}

async function cmdExportSkills(a: Args): Promise<void> {
  const target = flag(a, 'target') ?? 'agents';
  const base = SKILL_DIRS[target];
  if (base === undefined) die(`--target must be one of ${Object.keys(SKILL_DIRS).join(', ')}`);
  const dir = flag(a, 'dir') ?? process.cwd();
  const skills = await httpBrain(BASE, TOKEN).skills(currentProject(a));
  if (skills.length === 0) {
    process.stdout.write(`No procedure has enough evidence for a skill yet (a fix verified in ${3}+ sessions, or approved).\n`);
  }
  if (!has(a, 'write')) {
    for (const s of skills) process.stdout.write(`--- ${base}/${s.name}/SKILL.md\n${renderSkillFile(s)}\n`);
    return;
  }
  const root = path.join(dir, base);
  const keep = new Set(skills.map((s) => s.name));
  for (const s of skills) {
    const file = path.join(root, s.name, 'SKILL.md');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, renderSkillFile(s));
    process.stdout.write(`wrote ${file}\n`);
  }
  // Retire skills Watchtower generated earlier that no longer have the evidence.
  if (existsSync(root)) {
    for (const name of readdirSync(root)) {
      if (!name.startsWith('watchtower-') || keep.has(name)) continue;
      const file = path.join(root, name, 'SKILL.md');
      if (existsSync(file) && readFileSync(file, 'utf8').includes(GENERATED_MARKER)) {
        rmSync(path.join(root, name), { recursive: true });
        process.stdout.write(`removed ${path.join(root, name)} (its evidence no longer qualifies)\n`);
      }
    }
  }
  if (skills.length > 0) process.stdout.write('Review the files and open a pull request; skills are instructions agents will follow.\n');
}

async function cmdConsolidate(a: Args): Promise<void> {
  const api = httpBrain(BASE, TOKEN);
  const apply = flag(a, 'apply');
  const reject = flag(a, 'reject');
  if (reject !== undefined) {
    process.stdout.write(`${JSON.stringify(await api.decideProposal(reject, 'reject'))}\n`);
    return;
  }
  const proposals = await api.proposeConsolidation(flag(a, 'project') === 'all' ? null : (flag(a, 'project') ?? currentProject(a)));
  if (proposals.length === 0) {
    process.stdout.write('No near-duplicate lessons to merge.\n');
    return;
  }
  for (const p of proposals) {
    const [keep, ...merge] = p.titles ?? [];
    process.stdout.write(`${p.id}  ${p.project_slug ?? '(all projects)'}  ${p.reason}\n  keep:  ${keep ?? p.target_id}\n${merge.map((t) => `  merge: ${t}`).join('\n')}\n`);
  }
  if (apply !== undefined) {
    const ids = apply === 'all' ? proposals.map((p) => p.id) : [apply];
    for (const id of ids) {
      const r = await api.decideProposal(id, 'apply');
      process.stdout.write(`applied ${r.id}: kept ${r.kept}\n`);
    }
  } else {
    process.stdout.write(`\nReview, then: watchtower consolidate --apply ID|all   (or --reject ID)\n`);
  }
}

async function cmdIntent(a: Args): Promise<void> {
  const instruction = a._.slice(1).join(' ').trim() || (process.stdin.isTTY ? '' : readFileSync(0, 'utf8').trim());
  if (instruction.length < 3) die('usage: watchtower intent "what you want done" [--project NAME] [--files a.ts,b.ts] [--refine] [--json]   (or pipe the request on stdin)');
  const r = await httpBrain(BASE, TOKEN).intent({
    instruction,
    project: currentProject(a),
    files: flag(a, 'files')?.split(',').map((f) => f.trim()).filter((f) => f !== ''),
    refine: has(a, 'refine'),
  });
  process.stdout.write(has(a, 'json') ? `${JSON.stringify(r.pack, null, 2)}\n` : `${r.markdown}\n`);
}

async function cmdStats(a: Args): Promise<void> {
  const api = httpBrain(BASE, TOKEN);
  process.stdout.write(`${JSON.stringify(await api.stats(flag(a, 'project') ?? null), null, 2)}\n`);
}

async function checkStale(dir: string, project: string | null, apply: boolean, quiet: boolean): Promise<number> {
  const tracked = trackedFiles(dir);
  if (tracked === null) {
    if (!quiet) process.stdout.write(`${dir} is not a git repository; nothing to check.\n`);
    return 0;
  }
  const api = httpBrain(BASE, TOKEN);
  const res = await api.recall({ project, limit: 100, include_sessions: false });
  const stale = staleLessons(res.lessons, tracked);
  if (!quiet) for (const l of stale) process.stdout.write(`stale: ${l.title.slice(0, 100)} (files: ${(l.files ?? []).join(', ')}) [${l.id}]\n`);
  if (stale.length > 0 && apply) {
    const r = await api.markStale(stale.map((l) => l.id), 'cited files no longer exist in the repository');
    if (!quiet || r.marked > 0) process.stdout.write(`marked ${r.marked} lesson(s) stale; they stop appearing in recall until the problem is seen again\n`);
  } else if (!quiet) {
    process.stdout.write(stale.length === 0 ? 'No stale lessons.\n' : `${stale.length} stale lesson(s). Mark them with: watchtower check --apply\n`);
  }
  return stale.length;
}

async function cmdCheck(a: Args): Promise<void> {
  await checkStale(flag(a, 'dir') ?? process.cwd(), currentProject(a), has(a, 'apply'), false);
}

async function cmdExportRules(a: Args): Promise<void> {
  const api = httpBrain(BASE, TOKEN);
  const target = flag(a, 'target') ?? 'auto';
  const valid = ['auto', 'claude', 'claude-md', 'agents', 'cursor'];
  if (!valid.includes(target)) die(`--target must be one of ${valid.join(', ')}`);
  const project = currentProject(a);
  const dir = flag(a, 'dir') ?? process.cwd();
  const plan = target === 'auto' ? planExport(dir, existsSync) : { targets: [singleTarget(dir, target)!], warnings: [] };
  if (target === 'claude-md' && !existsSync(path.join(dir, 'CLAUDE.md')) && existsSync(path.join(dir, 'AGENTS.md'))) {
    plan.warnings.push('creating CLAUDE.md stops Claude Code from reading AGENTS.md (its fallback applies only when no CLAUDE.md exists). --target claude writes .claude/rules/watchtower.md and avoids this.');
  }
  if (!has(a, 'write')) {
    const text = await api.rules(project, target === 'cursor' ? 'cursor' : 'markdown');
    process.stdout.write(text);
    for (const t of plan.targets) process.stderr.write(`would write: ${path.relative(dir, t.file) || t.file} (${t.tool})\n`);
    for (const w of plan.warnings) process.stderr.write(`note: ${w}\n`);
    return;
  }
  // Lessons about deleted code must not become permanent rules.
  await checkStale(dir, project, true, true).catch(() => 0);
  const md = await api.rules(project, 'markdown');
  let cursor: string | null = null;
  for (const t of plan.targets) {
    mkdirSync(path.dirname(t.file), { recursive: true });
    let next: string;
    if (t.format === 'cursor') {
      cursor ??= await api.rules(project, 'cursor');
      next = cursor;
    } else if (t.format === 'whole') {
      next = md;
    } else {
      try {
        const merged = mergeRulesBlock(existsSync(t.file) ? readFileSync(t.file, 'utf8') : '', md);
        if (merged.edited) process.stderr.write(`note: the Watchtower block in ${t.file} had been edited by hand; it was replaced. Put lasting edits outside the block.\n`);
        next = merged.text;
      } catch (err) {
        if (err instanceof RulesBlockError) die(`${t.file}: ${err.message}`);
        throw err;
      }
    }
    writeFileSync(t.file, next);
    process.stdout.write(`wrote ${t.file} (${t.tool})\n`);
  }
  for (const w of plan.warnings) process.stderr.write(`note: ${w}\n`);
  if (plan.targets.length > 0) process.stdout.write('Running agents pick this up after /clear, /compact or a restart.\n');
}

async function cmdHandoff(a: Args): Promise<void> {
  const api = httpBrain(BASE, TOKEN);
  const sub = a._[1] ?? 'list';
  const id = a._[2];
  const project = currentProject(a);
  const agent = flag(a, 'agent') ?? 'human';
  const out = (s: string): void => void process.stdout.write(s.endsWith('\n') ? s : `${s}\n`);
  if (sub === 'list') {
    const hs = await api.handoffs(project, flag(a, 'status') ?? 'active');
    if (has(a, 'json')) return out(JSON.stringify(hs, null, 2));
    if (hs.length === 0) return out('No handoffs.');
    for (const h of hs) out(`h${shortId(h.id)}  ${h.status.padEnd(9)} ${h.title}  (from ${h.from_agent}${h.to_agent !== null ? ` for ${h.to_agent}` : ''}, ${h.created_at.slice(0, 10)}${h.claimed_by !== null && h.status === 'claimed' ? `, claimed by ${h.claimed_by}` : ''})`);
    return;
  }
  if (sub === 'log') {
    const log = await api.coordination(project, Number(flag(a, 'limit') ?? 50));
    for (const e of log.reverse()) out(`${e.at.slice(0, 16).replace('T', ' ')}  ${e.actor}${e.model !== null ? ` (${e.model})` : ''} ${e.kind}${e.handoff_id !== null ? ` h${shortId(e.handoff_id)}` : ''}${e.text !== null ? `: ${e.text.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`);
    return;
  }
  if (sub === 'create') {
    const title = flag(a, 'title');
    const summary = flag(a, 'summary') ?? (process.stdin.isTTY ? undefined : readFileSync(0, 'utf8').trim());
    if (title === undefined || summary === undefined || summary === '') die('usage: watchtower handoff create --title "…" --summary "…" (or the summary on stdin) [--next "a;b"] [--questions "a;b"] [--files a,b] [--to AGENT]');
    const split = (v: string | undefined, sep: string) => (v === undefined ? undefined : v.split(sep).map((x) => x.trim()).filter((x) => x !== ''));
    const h = await api.createHandoff({ project, title, summary, next_steps: split(flag(a, 'next'), ';'), open_questions: split(flag(a, 'questions'), ';'), files: split(flag(a, 'files'), ','), to_agent: flag(a, 'to') ?? null, agent });
    return out(has(a, 'json') ? JSON.stringify(h, null, 2) : `h${shortId(h.id)}  ${h.id}`);
  }
  if (id === undefined) die(`usage: watchtower handoff ${sub} ID`);
  if (sub === 'show') {
    const r = await api.handoff(id);
    return out(has(a, 'json') ? JSON.stringify(r, null, 2) : renderHandoff(r.handoff, r.log));
  }
  if (!['claim', 'release', 'done', 'cancel', 'note'].includes(sub)) die(`unknown handoff command: ${sub}`);
  const h = await api.transitionHandoff(id, { action: sub as 'claim', agent, text: flag(a, 'text') });
  out(`h${shortId(h.id)} is now ${h.status}`);
}

async function cmdStore(a: Args): Promise<void> {
  const sub = a._[1];
  const { createStore, ingest, loadStoreState, publish, saveStoreState, sdkStoreClient } = await import('./store.js');
  if (sub === 'create') {
    const name = flag(a, 'name') ?? 'watchtower';
    process.stdout.write(`${await createStore(name)}\n`);
    process.stderr.write('Attach it to sessions with access "read_only", then run: watchtower store publish --store <id>\n');
    return;
  }
  const storeId = flag(a, 'store') ?? process.env.WATCHTOWER_MEMORY_STORE;
  if ((sub !== 'publish' && sub !== 'ingest') || storeId === undefined || !/^memstore_[A-Za-z0-9]+$/.test(storeId)) {
    die('usage: watchtower store create [--name N] | publish --store memstore_… [--project A,B] [--model M] [--force] [--dry-run] | ingest --store memstore_… [--project P] [--dry-run]   (needs ANTHROPIC_API_KEY)');
  }
  const client = await sdkStoreClient(storeId);
  const api = httpBrain(BASE, TOKEN);
  const state = loadStoreState();
  if (sub === 'publish') {
    const projects = (flag(a, 'project')?.split(',').map((p) => p.trim()).filter((p) => p !== '') ?? [currentProject(a)].filter((p): p is string => p !== null));
    if (projects.length === 0) die('no project: pass --project NAME');
    const r = await publish(storeId, client, api, { projects, model: flag(a, 'model') ?? null, force: has(a, 'force'), dryRun: has(a, 'dry-run'), state });
    if (!has(a, 'dry-run')) saveStoreState(state);
    const p = r.plan;
    process.stdout.write(`${has(a, 'dry-run') ? 'Would publish' : 'Published'}: ${p.create.length} created, ${p.update.length} updated, ${p.remove.length} removed, ${p.unchanged} unchanged.\n`);
    for (const c of p.conflicts) process.stdout.write(`  kept ${c.path}: ${c.reason}${has(a, 'force') ? '' : ' (--force to overwrite)'}\n`);
    for (const f of r.failed) process.stdout.write(`  failed ${f.path}: ${f.error}\n`);
    if (r.failed.length > 0) process.exitCode = 1;
    return;
  }
  const r = await ingest(storeId, client, api, { project: currentProject(a), dryRun: has(a, 'dry-run'), state });
  if (!has(a, 'dry-run')) saveStoreState(state);
  process.stdout.write(`${r.candidates} new or changed memories; ${has(a, 'dry-run') ? 'would record' : 'recorded'} ${has(a, 'dry-run') ? r.candidates : r.recorded} as candidate lessons; ${r.skipped} skipped.\n`);
  for (const f of r.refused) process.stdout.write(`  refused ${f.path}: ${f.error}\n`);
}

async function cmdMembers(a: Args): Promise<void> {
  const sub = a._[1] ?? 'list';
  const call = async (method: string, p: string, body?: unknown) => {
    const res = await fetch(`${BASE}${p}`, { method, headers: headers(), body: body === undefined ? undefined : JSON.stringify(body) });
    if (!res.ok) die(`${res.status} ${(await res.text()).slice(0, 300)}`);
    return res.json() as Promise<Record<string, unknown>>;
  };
  if (sub === 'add') {
    const name = a._.slice(2).join(' ').trim() || flag(a, 'name');
    if (name === undefined || name === '') die('usage: watchtower members add NAME');
    const m = await call('POST', '/api/members', { name });
    process.stdout.write(`${m.id}  ${m.name}\n\nTheir token (shown once; give it to them privately):\n\n  ${m.token}\n\nThey set WATCHTOWER_API_TOKEN to it in their hooks, CLI and MCP client.\n`);
    return;
  }
  if (sub === 'revoke') {
    const id = a._[2];
    if (id === undefined) die('usage: watchtower members revoke ID');
    process.stdout.write(`${JSON.stringify(await call('DELETE', `/api/members/${encodeURIComponent(id)}`))}\n`);
    return;
  }
  const r = (await call('GET', '/api/members')) as { members: Array<{ id: string; name: string; created_at: string; last_used_at: string | null; revoked_at: string | null }> };
  if (has(a, 'json')) return void process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
  if (r.members.length === 0) return void process.stdout.write('No members: this server is in solo mode.\n');
  for (const m of r.members) process.stdout.write(`${m.id}  ${m.name}  since ${m.created_at.slice(0, 10)}  last used ${m.last_used_at?.slice(0, 16).replace('T', ' ') ?? 'never'}${m.revoked_at !== null ? '  (revoked)' : ''}\n`);
}

async function cmdGuards(a: Args): Promise<void> {
  const api = httpBrain(BASE, TOKEN);
  const sub = a._[1] ?? 'list';
  const sid = (g: { id: string }) => `g${g.id.replace(/-/g, '').slice(0, 8)}`;
  const resolve = async (ref: string | undefined): Promise<string> => {
    if (ref === undefined) die(`usage: watchtower guards ${sub} ID`);
    const v = ref.replace(/^\[?wt:/, '').replace(/\]$/, '').replace(/^g(?=[0-9a-f]{8}$)/, '');
    if (/^[0-9a-f-]{36}$/.test(v)) return v;
    const hit = (await api.guards(null)).filter((g) => g.id.replace(/-/g, '').startsWith(v));
    if (hit.length !== 1) die(hit.length === 0 ? `no guard ${ref}` : `${ref} is ambiguous`);
    return hit[0]!.id;
  };
  if (sub === 'list') {
    const gs = await api.guards(flag(a, 'project') ?? null);
    if (has(a, 'json')) return void process.stdout.write(`${JSON.stringify(gs, null, 2)}\n`);
    if (gs.length === 0) return void process.stdout.write('No guards.\n');
    for (const g of gs) process.stdout.write(`${sid(g)}  ${g.disabled_at !== null ? 'disabled' : g.mode.padEnd(8)} ${g.tool} ${g.field} ${g.match} ${JSON.stringify(g.pattern)}${g.project_slug !== null ? ` (${g.project_slug})` : ''}${g.verified ? '' : '  UNSIGNED: logged, not enforced'}\n    ${g.reason}\n`);
    return;
  }
  if (sub === 'add') {
    const pattern = flag(a, 'prefix') ?? flag(a, 'glob') ?? flag(a, 'contains') ?? flag(a, 'regex');
    const match = flag(a, 'prefix') !== undefined ? 'prefix' : flag(a, 'glob') !== undefined ? 'glob' : flag(a, 'contains') !== undefined ? 'contains' : 'regex';
    const reason = flag(a, 'reason');
    if (pattern === undefined || reason === undefined) die('usage: watchtower guards add --tool Bash (--prefix "npm publish" | --glob … | --contains … | --regex …) --reason "why" [--field command|path|any] [--project P] [--mode observe|ask|deny] [--lesson ID]');
    const g = await api.createGuard({ tool: flag(a, 'tool') ?? 'Bash', field: (flag(a, 'field') ?? (flag(a, 'glob') !== undefined && (flag(a, 'tool') ?? '').match(/edit|write/i) ? 'path' : 'command')) as 'command', match: match as 'prefix', pattern, reason, mode: (flag(a, 'mode') ?? 'observe') as 'observe', project: flag(a, 'project') ?? null, lesson_id: flag(a, 'lesson') ?? null });
    process.stdout.write(`${sid(g)}  ${g.mode}${g.mode === 'observe' ? ': it logs what it would block. When its hits look right: watchtower guards mode ' + sid(g) + ' ask|deny' : ''}\n`);
    return;
  }
  if (sub === 'mode') {
    const id = await resolve(a._[2]);
    const mode = a._[3];
    if (mode !== 'observe' && mode !== 'ask' && mode !== 'deny') die('usage: watchtower guards mode ID observe|ask|deny');
    const g = await api.updateGuard(id, { mode });
    return void process.stdout.write(`${sid(g)} is now ${g.mode}\n`);
  }
  if (sub === 'disable' || sub === 'enable') {
    const g = await api.updateGuard(await resolve(a._[2]), { disabled: sub === 'disable' });
    return void process.stdout.write(`${sid(g)} ${g.disabled_at !== null ? 'disabled' : 'enabled'}\n`);
  }
  if (sub === 'report') {
    const days = Number(flag(a, 'days') ?? 30);
    const [rows, gs] = await Promise.all([api.guardReport(days), api.guards(null)]);
    if (has(a, 'json')) return void process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    if (rows.length === 0) return void process.stdout.write(`No guard fired in the last ${days} days.\n`);
    for (const g of gs) {
      const mine = rows.filter((r) => r.guard_id === g.id);
      if (mine.length === 0) continue;
      process.stdout.write(`${sid(g)}  ${g.mode}  ${g.tool} ${JSON.stringify(g.pattern)}: ${mine.map((r) => `${r.effect} ${r.n} (${r.sessions} sessions)`).join(', ')}\n`);
    }
    return;
  }
  if (sub === 'test') {
    const tool = flag(a, 'tool') ?? 'Bash';
    const value = a._.slice(2).join(' ');
    if (value === '') die('usage: watchtower guards test [--tool Bash] "the command or path"   (logs nothing)');
    const { decide, guardKey, toolCall } = await import('../brain/guards.js');
    const gs = await api.guards(flag(a, 'project') ?? null);
    const input = /edit|write|read/i.test(tool) ? { file_path: value } : { command: value };
    // Signatures are checked on the server; here every guard is shown as if signed.
    const d = decide(gs.map((g) => ({ ...g, signature: null })), toolCall(tool, input), { key: guardKey({ WATCHTOWER_GUARD_KEY: 'x'.repeat(32) }), project: flag(a, 'project') ?? currentProject(a) });
    const matched = gs.filter((g) => d.hits.some((h) => h.guard_id === g.id));
    process.stdout.write(matched.length === 0 ? 'No guard matches.\n' : matched.map((g) => `${sid(g)}  ${g.mode}: ${g.reason}`).join('\n') + '\n');
    return;
  }
  die(`unknown guards command: ${sub}`);
}

async function cmdLedger(a: Args): Promise<void> {
  const api = httpBrain(BASE, TOKEN);
  const lesson = flag(a, 'lesson');
  const session = flag(a, 'session');
  if (lesson !== undefined) {
    const r = await api.exposure(lesson);
    if (has(a, 'json')) return void process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    process.stdout.write(`${renderExposure(r.lesson.title, r.exposure)}\n`);
    for (const v of r.revocations) process.stdout.write(`Revoked ${v.at.slice(0, 10)} by ${v.revoked_by}: ${v.reason} (it had reached ${v.sessions_shown} session${v.sessions_shown === 1 ? '' : 's'})\n`);
    return;
  }
  if (session !== undefined) {
    const r = await api.sessionLedger(session);
    if (has(a, 'json')) return void process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    if (r.told.length === 0 && r.guards.length === 0) return void process.stdout.write('Watchtower told this session nothing.\n');
    for (const t of r.told) {
      process.stdout.write(`${t.at.slice(0, 16).replace('T', ' ')}  ${t.channel} ${t.arm === 'on' ? (t.presentation === 'index' ? 'pointers' : 'shown') : 'WITHHELD (control arm)'}${t.model !== null ? `  ${t.model}` : ''}\n`);
      for (const l of t.lessons) process.stdout.write(`    [wt:${l.id.replace(/-/g, '').slice(0, 8)}] ${l.title ?? '(deleted)'}${l.revoked ? '  REVOKED' : l.status === 'dismissed' ? '  dismissed' : ''}\n`);
    }
    for (const g of r.guards) process.stdout.write(`${g.at.slice(0, 16).replace('T', ' ')}  guard [wt:g${g.guard_id.replace(/-/g, '').slice(0, 8)}] ${g.effect} (${g.tool ?? 'tool'})\n`);
    return;
  }
  const rs = await api.revocations(currentProject(a));
  if (rs.length === 0) return void process.stdout.write('No revocations. Use --lesson ID or --session KEY to see what agents were told.\n');
  for (const v of rs) process.stdout.write(`${v.at.slice(0, 10)}  [wt:${v.lesson_id.replace(/-/g, '').slice(0, 8)}] ${v.title}\n    ${v.reason} (reached ${v.sessions_shown} sessions; models ${v.models.join(', ') || 'none'})\n`);
}

async function cmdRevoke(a: Args): Promise<void> {
  const id = a._[1];
  const reason = flag(a, 'reason');
  if (id === undefined || reason === undefined) die('usage: watchtower revoke LESSON_ID --reason "why it is wrong"   (owner only; agents shown it are told it was withdrawn)');
  const r = await httpBrain(BASE, TOKEN).revoke(id, reason);
  process.stdout.write(`Revoked. ${r.exposure.sessions === 0 ? 'No session had been shown it.' : `It had been shown in ${r.exposure.sessions} session(s) on ${Object.keys(r.exposure.by_model).join(', ')}; briefs in this project will say it was withdrawn until ${r.revocation.notify_until.slice(0, 10)}.`}\nRe-run \`watchtower export-rules --write\`, \`export-skills --write\` and \`store publish\` where you use them, to remove it from files.\n`);
}

async function cmdExportMemory(a: Args): Promise<void> {
  if (has(a, 'schema')) return void process.stdout.write(`${JSON.stringify(pamJsonSchema(), null, 2)}\n`);
  const doc = await httpBrain(BASE, TOKEN).exportMemory(flag(a, 'project') === 'all' ? null : currentProject(a));
  const out = `${JSON.stringify(doc, null, 2)}\n`;
  const file = flag(a, 'out');
  if (file !== undefined) {
    writeFileSync(file, out, { mode: 0o600 });
    process.stderr.write(`${doc.records.length} lessons and ${doc.revocations.length} revocations written to ${file}\n`);
  } else process.stdout.write(out);
}

async function cmdImportMemory(a: Args): Promise<void> {
  const file = a._[1];
  if (file === undefined) die('usage: watchtower import-memory FILE.json [--project NAME]   (Portable Agent Memory v1)');
  const r = await httpBrain(BASE, TOKEN).importMemory(JSON.parse(readFileSync(file, 'utf8')), currentProject(a));
  process.stdout.write(`Imported ${r.imported} as candidate lessons (origin native: never in a rules file without approval).\n`);
  for (const d of r.dropped) process.stdout.write(`  dropped ${d.id}: ${d.why}\n`);
  for (const f of r.refused) process.stdout.write(`  refused "${f.statement}": ${f.error}\n`);
}

async function cmdGateway(a: Args): Promise<void> {
  const { startLocalGateway } = await import('../gateway/local.js');
  const port = Number(flag(a, 'port') ?? process.env.WATCHTOWER_GATEWAY_PORT ?? 5010);
  const g = await startLocalGateway({ port, host: flag(a, 'host'), base: BASE, token: TOKEN, api: httpBrain(BASE, TOKEN) });
  const u = `http://127.0.0.1:${g.port}`;
  process.stderr.write(`Watchtower gateway on ${u} (capture ${process.env.WATCHTOWER_GATEWAY_CAPTURE ?? 'errors'}, inject ${process.env.WATCHTOWER_GATEWAY_INJECT ?? 'off'}), reporting to ${BASE}\n\n  ANTHROPIC_BASE_URL=${u}/anthropic\n  OPENAI_BASE_URL=${u}/openai/v1\n  (Gemini: ${u}/gemini, DeepSeek: ${u}/deepseek/v1, Ollama: ${u}/ollama/v1, OpenRouter: ${u}/openrouter/v1)\n`);
  await new Promise(() => undefined);
}

async function cmdBench(a: Args): Promise<void> {
  const api = httpBrain(BASE, TOKEN);
  const sub = a._[1] ?? 'list';
  if (sub === 'add') {
    const key = a._[2];
    if (key === undefined) die('usage: watchtower bench add SESSION_KEY [--verify CMD] [--prompt TEXT] [--git-head SHA] [--repo-url URL] [--shareable]');
    const t = await api.benchAddTask({ session_key: key, verify_cmd: flag(a, 'verify'), prompt: flag(a, 'prompt'), git_head: flag(a, 'git-head'), repo_url: flag(a, 'repo-url'), shareable: has(a, 'shareable') });
    process.stdout.write(`${t.id.slice(0, 8)}  ${t.project_slug ?? '-'}  verify: ${t.verify_cmd}  at ${t.git_head ?? 'NO COMMIT (pass --git-head)'}${t.shareable ? '  shareable' : ''}\n`);
    return;
  }
  if (sub === 'list') {
    const ts = await api.benchTasks();
    if (has(a, 'json')) return void process.stdout.write(`${JSON.stringify(ts, null, 2)}\n`);
    if (ts.length === 0) return void process.stdout.write('No tasks. Opt a session in with: watchtower bench add SESSION_KEY\n');
    for (const t of ts) process.stdout.write(`${t.id.slice(0, 8)}  ${t.project_slug ?? '-'}  ${t.git_head?.slice(0, 10) ?? 'no commit'}  verify: ${t.verify_cmd}${t.shareable ? '  shareable' : ''}\n    ${t.prompt.replace(/\s+/g, ' ').slice(0, 100)}\n`);
    return;
  }
  if (sub === 'run') {
    const repo = flag(a, 'repo');
    const models = flag(a, 'models')?.split(',').map((m) => m.trim()).filter((m) => m !== '') ?? [];
    const agent = flag(a, 'agent') ?? process.env.WATCHTOWER_BENCH_AGENT;
    if (repo === undefined || models.length === 0 || agent === undefined) {
      die('usage: watchtower bench run --repo PATH --models a,b --agent "claude -p \\"$(cat {prompt_file})\\" --model {model}" [--harness NAME] [--arms off,on,poison] [--repeat N] [--timeout SEC] [--tasks ID,…] [--dry-run]');
    }
    const { runBench } = await import('../bench/runner.js');
    const arms = flag(a, 'arms')?.split(',').filter((x): x is 'off' | 'on' | 'poison' => x === 'off' || x === 'on' || x === 'poison');
    const rs = await runBench(api, { repo: path.resolve(repo), models, agent, harness: flag(a, 'harness') ?? 'custom', arms, repeat: Number(flag(a, 'repeat') ?? 1), timeoutSec: Number(flag(a, 'timeout') ?? 900), tasks: flag(a, 'tasks')?.split(','), dryRun: has(a, 'dry-run'), log: (l) => process.stderr.write(`${l}\n`) });
    if (!has(a, 'dry-run')) process.stdout.write(`${rs.length} run(s) recorded. See: watchtower bench report\n`);
    return;
  }
  if (sub === 'report') {
    const days = Number(flag(a, 'days') ?? 90);
    const r = await api.benchReport(days);
    const { renderReport, summarize } = await import('../bench/core.js');
    const sums = summarize(r.rows);
    const out = has(a, 'json') ? `${JSON.stringify({ days, tasks: r.tasks, summary: sums }, null, 2)}\n` : `${renderReport(sums, { days, tasks: r.tasks, generated: new Date() })}\n`;
    const file = flag(a, 'out');
    if (file !== undefined) writeFileSync(file, out);
    else process.stdout.write(out);
    return;
  }
  if (sub === 'export') {
    // The open benchmark: only tasks their owners marked shareable.
    const ts = (await api.benchTasks()).filter((t) => t.shareable).map(({ prompt, verify_cmd, repo_url, git_head, project_slug, id }) => ({ id, project_slug, repo_url, git_head, prompt, verify_cmd }));
    const out = `${JSON.stringify({ format: 'watchtower-bench-tasks', version: '1.0', tasks: ts }, null, 2)}\n`;
    const file = flag(a, 'out');
    if (file !== undefined) writeFileSync(file, out, { mode: 0o600 });
    else process.stdout.write(out);
    return;
  }
  die(`unknown bench command: ${sub}`);
}

async function cmdConnections(a: Args): Promise<void> {
  const revoke = flag(a, 'revoke');
  const url = revoke !== undefined ? `${BASE}/api/oauth/grants/${encodeURIComponent(revoke)}` : `${BASE}/api/oauth/grants`;
  const res = await fetch(url, { method: revoke !== undefined ? 'DELETE' : 'GET', headers: headers() });
  if (!res.ok) die(`${res.status} ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as { grants?: Array<{ id: string; client_name: string; client_id: string; scope: string[]; created_at: string; last_used_at: string | null; revoked_at: string | null }> };
  if (has(a, 'json') || body.grants === undefined) {
    process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
    return;
  }
  const live = body.grants.filter((g) => g.revoked_at === null || has(a, 'all'));
  if (live.length === 0) process.stdout.write('No connected clients.\n');
  for (const g of live) {
    const write = g.scope.includes('watchtower:write') ? 'read+write' : 'read';
    process.stdout.write(`${g.id}  ${g.client_name}  ${write}  since ${g.created_at.slice(0, 10)}  last used ${g.last_used_at?.slice(0, 16).replace('T', ' ') ?? 'never'}${g.revoked_at !== null ? '  (revoked)' : ''}\n`);
  }
}

async function cmdForget(a: Args): Promise<void> {
  const key = a._[1];
  if (key === undefined) die('usage: watchtower forget SESSION_KEY --yes');
  if (!has(a, 'yes')) die(`this deletes ${key}, its transcript, its turns, and lessons only it produced. Re-run with --yes.`);
  const api = httpBrain(BASE, TOKEN);
  process.stdout.write(`${JSON.stringify(await api.forgetSession(key))}\n`);
}

function shellDir(): string {
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(homedir(), '.config'), 'watchtower', 'shell');
}

function repoShellSource(name: string): string {
  // dist/cli.mjs -> ../hooks/shell, and src/cli/index.ts -> ../../hooks/shell
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../hooks/shell', '../../hooks/shell']) {
    const p = path.resolve(here, rel, name);
    if (existsSync(p)) return p;
  }
  die(`cannot find hooks/shell/${name} next to this install`);
}

async function cmdInstallShell(a: Args): Promise<void> {
  const shell = flag(a, 'shell') ?? (process.env.SHELL?.includes('zsh') === true ? 'zsh' : 'bash');
  if (shell !== 'zsh' && shell !== 'bash') die('--shell must be zsh or bash');
  const dest = path.join(shellDir(), `watchtower.${shell}`);
  mkdirSync(path.dirname(dest), { recursive: true });
  copyFileSync(repoShellSource(`watchtower.${shell}`), dest);
  chmodSync(dest, 0o644);
  const rc = path.join(homedir(), shell === 'zsh' ? '.zshrc' : '.bashrc');
  const line = `[ -f "${dest}" ] && source "${dest}"  # Watchtower terminal capture`;
  const content = existsSync(rc) ? readFileSync(rc, 'utf8') : '';
  if (!content.includes(dest)) writeFileSync(rc, `${content}${content.endsWith('\n') || content === '' ? '' : '\n'}${line}\n`);
  process.stdout.write(
    `installed ${dest}\nsourced from ${rc}\n\nOpen a new terminal. Commands are spooled locally to ${spoolPath()} (mode 600);\n` +
      'output is never recorded, and a command starting with a space is skipped.\n' +
      '`watchtower sync` posts them to your server. Turn off for a shell: export WATCHTOWER_TERMINAL=0\n',
  );
}

async function cmdDoctor(): Promise<void> {
  const ok = (m: string) => process.stdout.write(`  ok    ${m}\n`);
  const bad = (m: string) => {
    process.stdout.write(`  FAIL  ${m}\n`);
    process.exitCode = 1;
  };
  const warn = (m: string) => process.stdout.write(`  warn  ${m}\n`);
  process.stdout.write(`watchtower ${WATCHTOWER_VERSION}, server ${BASE}\n`);
  if (/ora-watchtower/i.test(BASE)) bad('WATCHTOWER_URL names Braintied\'s host; point it at your own server');
  try {
    const res = await fetch(`${BASE}/health?deep=1`, { signal: AbortSignal.timeout(5000) });
    const body = (await res.json()) as { db?: boolean; version?: string };
    if (body.db === true) ok(`server up, database reachable (server ${body.version ?? '?'})`);
    else bad('server answered but the database is not reachable');
  } catch (err) {
    bad(`server not reachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    await httpBrain(BASE, TOKEN).stats(null);
    ok(`API answers${TOKEN !== undefined && TOKEN !== '' ? ' with your token' : ''}`);
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    if (m.includes('401')) bad('API refused the request: set WATCHTOWER_API_TOKEN to the server\'s token');
    else bad(`API: ${m}`);
  }
  const hookDir = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), '.claude'), 'hooks', 'watchtower');
  if (existsSync(path.join(hookDir, 'lib', 'refuse-hosted.sh'))) ok('Claude Code hooks installed with their lib');
  else if (existsSync(path.join(homedir(), '.claude', 'hooks', 'session-ingest.sh'))) bad('8.x hooks without lib/: run npm run install-hooks');
  else warn('Claude Code hooks not installed (npm run install-hooks)');
  const settings = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), '.claude'), 'settings.json');
  if (existsSync(settings) && readFileSync(settings, 'utf8').includes('hooks/watchtower/session-track.sh')) ok('SessionStart brief registered');
  else warn('SessionStart brief not registered in settings.json');
  for (const adapter of ADAPTERS) {
    if (adapter.postsSession === false) continue;
    if (adapter.detect()) ok(`${adapter.id} found on this machine (watchtower sync picks it up)`);
  }
  const spool = spoolPath();
  if (existsSync(spool)) ok(`terminal capture on: ${readSpool(spool).length} command(s) waiting for sync`);
  else warn('terminal capture not installed (watchtower install-shell)');
  if (TOKEN === undefined || TOKEN === '') warn('no WATCHTOWER_API_TOKEN: fine on localhost only');
}

const HELP = `watchtower ${WATCHTOWER_VERSION}

  sync [--only codex,cursor,opencode,grok,terminal] [--since 30d] [--dry-run] [--force] [--watch SECONDS]
  import FILE [--source auto|claude_ai|chatgpt|deepseek|import] [--project NAME] [--dry-run]
  brief [--project NAME|all] [--q TEXT]
  history [QUERY] [--category ${TURN_CATEGORIES.join('|')}] [--role user|agent] [--project NAME] [--since 7d] [--limit N] [--json]
  stats [--project NAME]
  digest [--days 7] [--project NAME] [--json]
  gating [--days 90] [--apply] [--json]      does memory help, per lesson class, model and harness?
  gating set CLASS MODEL HARNESS pilot|on|index_only|off [--presentation full|index] [--holdout 0.15]
  export-rules [--target auto|claude|claude-md|agents|cursor] [--project NAME] [--write] [--dir PATH]
  intent "REQUEST" [--project NAME] [--files a,b] [--refine] [--json]   a task brief from your history; pipe it into any agent
  hook session-start|prompt|tool-failure|subagent-start|pre-compact --harness NAME [--format claude|text]   any harness's hooks
  export-skills [--target agents|claude|copilot] [--project NAME] [--write] [--dir PATH]   SKILL.md for procedures verified in 3+ sessions
  consolidate [--project NAME|all] [--apply ID|all] [--reject ID]   merge near-duplicate lessons (proposed, then applied by you)
  check [--project NAME] [--dir PATH] [--apply]   find lessons about files that no longer exist
  handoff [list|show ID|create|claim ID|release ID|done ID|cancel ID|note ID|log] [--project NAME] [--title T --summary S --next "a;b" --to AGENT] [--text T]   work left between agents
  store create|publish|ingest --store memstore_… [--project P] [--force] [--dry-run]   sync with a Managed Agents memory store (needs ANTHROPIC_API_KEY)
  members [list|add NAME|revoke ID]   team members, one token each (owner only)
  guards [list|add|mode ID observe|ask|deny|disable ID|enable ID|report|test \"cmd\"]   enforcement: owner-approved, signed rules a PreToolUse hook applies
  ledger [--lesson ID | --session KEY]   what agents were told, on what evidence; revocations
  revoke LESSON_ID --reason "why"   withdraw a lesson everywhere; agents shown it are told (owner only)
  export-memory [--project NAME|all] [--out FILE] [--schema]   Portable Agent Memory v1 (docs/memory-format.md)
  import-memory FILE [--project NAME]   import a PAM v1 document as candidate lessons
  gateway [--port 5010]   a local model-API proxy: capture failed tool calls, optional labelled memory injection, for agents with no hooks
  bench add SESSION | list | run --repo P --models a,b --agent CMD | report | export   the memory benchmark: off vs on vs poisoned, per model
  connections [--revoke GRANT_ID] [--all] [--json]   remote MCP clients you approved (claude.ai, Desktop, Claude Code)
  forget SESSION_KEY --yes
  install-shell [--shell zsh|bash]
  doctor

Server: WATCHTOWER_URL (default ${DEFAULT_WATCHTOWER_URL}); token: WATCHTOWER_API_TOKEN.
`;

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const a = parseArgs(argv);
  const cmd = a._[0];
  switch (cmd) {
    case 'sync': {
      const watch = flag(a, 'watch');
      await cmdSync(a);
      if (watch !== undefined) {
        const every = Math.max(30, Number(watch)) * 1000;
        for (;;) {
          await new Promise((r) => setTimeout(r, every));
          await cmdSync(a).catch((err) => process.stderr.write(`watchtower: ${err instanceof Error ? err.message : String(err)}\n`));
        }
      }
      return;
    }
    case 'import':
      return cmdImport(a);
    case 'brief':
      return cmdBrief(a);
    case 'history':
      return cmdHistory(a);
    case 'stats':
      return cmdStats(a);
    case 'digest':
      return cmdDigest(a);
    case 'gating':
      return cmdGating(a);
    case 'check':
      return cmdCheck(a);
    case 'intent':
      return cmdIntent(a);
    case 'consolidate':
      return cmdConsolidate(a);
    case 'export-skills':
      return cmdExportSkills(a);
    case 'hook':
      return cmdHook(a);
    case 'export-rules':
      return cmdExportRules(a);
    case 'handoff':
    case 'handoffs':
      return cmdHandoff(a);
    case 'store':
      return cmdStore(a);
    case 'members':
      return cmdMembers(a);
    case 'guards':
    case 'guard':
      return cmdGuards(a);
    case 'ledger':
      return cmdLedger(a);
    case 'revoke':
      return cmdRevoke(a);
    case 'export-memory':
      return cmdExportMemory(a);
    case 'import-memory':
      return cmdImportMemory(a);
    case 'gateway':
      return cmdGateway(a);
    case 'bench':
      return cmdBench(a);
    case 'connections':
      return cmdConnections(a);
    case 'forget':
      return cmdForget(a);
    case 'install-shell':
      return cmdInstallShell(a);
    case 'doctor':
      return cmdDoctor();
    case undefined:
    case 'help':
    case '--help':
      process.stdout.write(HELP);
      return;
    case 'version':
      process.stdout.write(`${WATCHTOWER_VERSION}\n`);
      return;
    default:
      die(`unknown command "${cmd}"\n\n${HELP}`);
  }
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    // npm links the bin; compare the real file, not the link's name.
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  // `watchtower history | head` closes the pipe early; that is not an error.
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') process.exit(process.exitCode ?? 0);
    throw err;
  });
  main().catch((err) => die(err instanceof Error ? err.message : String(err)));
}
