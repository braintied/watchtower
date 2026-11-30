/**
 * Guards: enforcement through hooks, for a few rules a person approved.
 *
 * Memory is advisory; a hook can block (Claude Code PreToolUse returns
 * permissionDecision "deny" or "ask"). Blocking is where a memory layer
 * can do the most good and the most harm: one wrong block and people
 * uninstall it. So:
 *
 *  - Only the owner creates guards, and each one is signed with a key the
 *    database does not hold. A guard that was edited without the key never
 *    blocks, it only logs.
 *  - Matching is narrow: one tool (or a glob of tools) and a prefix, glob,
 *    substring or capped regex on one field (the command, or the path).
 *  - New guards observe: they log what they would have blocked, and block
 *    nothing. The owner moves one to "ask" (the human confirms) or "deny"
 *    after seeing its hits.
 *  - Every decision is logged, including explicit bypasses (overrides).
 *  - The hook fails open: a slow or absent server blocks nothing.
 *
 * Pure: matching, signing, decisions.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export const GUARD_MODES = ['observe', 'ask', 'deny'] as const;
export type GuardMode = (typeof GUARD_MODES)[number];
export const GUARD_MATCHES = ['prefix', 'glob', 'contains', 'regex'] as const;
export type GuardMatch = (typeof GUARD_MATCHES)[number];
export const GUARD_FIELDS = ['command', 'path', 'any'] as const;
export type GuardField = (typeof GUARD_FIELDS)[number];

export const MAX_PATTERN = 200;
const MAX_INPUT = 4000;

export interface Guard {
  id: string;
  project_slug: string | null;
  tool: string;
  field: GuardField;
  match: GuardMatch;
  pattern: string;
  mode: GuardMode;
  reason: string;
  lesson_id: string | null;
  signature: string | null;
  disabled_at: string | null;
}

export class GuardError extends Error {}

/** What a guard may look like. Throws GuardError. */
export function validateGuard(g: Pick<Guard, 'tool' | 'field' | 'match' | 'pattern' | 'reason'>): void {
  if (!/^[\w.*:-]{1,80}$/.test(g.tool)) throw new GuardError('tool must be a tool name or a glob of one, e.g. Bash or mcp__*');
  if (g.pattern.trim().length < 2 || g.pattern.length > MAX_PATTERN) throw new GuardError(`pattern must be 2 to ${MAX_PATTERN} characters`);
  if (g.match === 'regex') {
    try {
      new RegExp(g.pattern);
    } catch (e) {
      throw new GuardError(`invalid regex: ${(e as Error).message}`);
    }
    // Nested quantifiers are the usual catastrophic-backtracking shape.
    if (/\([^)]*[+*][^)]*\)[+*{]/.test(g.pattern)) throw new GuardError('regex has nested quantifiers; use a prefix or glob instead');
  }
  if (g.match === 'glob' && g.pattern.replace(/[*?]/g, '').trim().length < 2) throw new GuardError('glob matches almost everything');
  if (g.reason.trim().length < 8 || g.reason.length > 500) throw new GuardError('reason must be 8 to 500 characters: the agent and the human read it');
}

function globToRegex(glob: string): RegExp {
  const re = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${re}$`);
}

function toolMatches(pattern: string, tool: string): boolean {
  if (pattern === '*' || pattern === tool) return true;
  if (!pattern.includes('*')) return pattern.toLowerCase() === tool.toLowerCase();
  return new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i').test(tool);
}

/** Collapse whitespace so "git  push" and "git push" are the same command. */
export const normalizeCommand = (s: string) => s.replace(/\s+/g, ' ').trim();

export interface ToolCall {
  tool: string;
  command: string | null;
  path: string | null;
  raw: string;
}

/** The fields a guard can look at, from any harness's tool input. */
export function toolCall(tool: string, input: unknown): ToolCall {
  const o = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]).join(' ') : null);
  const command = str(o.command) ?? str(o.cmd) ?? str(o.script) ?? (typeof input === 'string' ? input : null);
  const path = str(o.file_path) ?? str(o.path) ?? str(o.filePath) ?? str(o.notebook_path) ?? null;
  const raw = (typeof input === 'string' ? input : JSON.stringify(input ?? {})).slice(0, MAX_INPUT);
  return { tool, command: command === null ? null : normalizeCommand(command).slice(0, MAX_INPUT), path: path?.slice(0, 1000) ?? null, raw };
}

/** A prefix ends at a word boundary: `npm publish` matches `npm publish --tag x`, not `npm publisher`. */
function prefixAt(v: string, p: string): boolean {
  if (!v.startsWith(p)) return false;
  if (v.length === p.length || /[\s/=:]$/.test(p)) return true;
  return /\s/.test(v[p.length] ?? '');
}

export function matches(g: Pick<Guard, 'tool' | 'field' | 'match' | 'pattern'>, call: ToolCall): boolean {
  if (!toolMatches(g.tool, call.tool)) return false;
  const values = g.field === 'command' ? [call.command] : g.field === 'path' ? [call.path] : [call.command, call.path, call.raw];
  const pattern = g.field === 'command' && g.match !== 'regex' ? normalizeCommand(g.pattern) : g.pattern;
  return values.some((v) => {
    if (v === null || v === '') return false;
    switch (g.match) {
      case 'prefix':
        // Each part of a chained command counts: `cd x && npm publish`.
        return (g.field === 'path' ? [v] : v.split(/\s*(?:&&|\|\||;|\|)\s*/)).some((part) => prefixAt(part.trim(), pattern));
      case 'contains':
        return v.includes(pattern);
      case 'glob':
        return globToRegex(pattern).test(v);
      case 'regex':
        return new RegExp(pattern).test(v);
    }
  });
}

// ── Signing ─────────────────────────────────────────────────────────────

/** The fields a signature covers. Changing any of them unsigns the guard. */
export function canonical(g: Pick<Guard, 'id' | 'project_slug' | 'tool' | 'field' | 'match' | 'pattern' | 'mode' | 'reason'>): string {
  return JSON.stringify([g.id, g.project_slug, g.tool, g.field, g.match, g.pattern, g.mode, g.reason]);
}

/** WATCHTOWER_GUARD_KEY, else derived from WATCHTOWER_API_TOKEN; null when neither is set. */
export function guardKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const k = (env.WATCHTOWER_GUARD_KEY ?? '').trim() || (env.WATCHTOWER_API_TOKEN ?? '').trim();
  if (k.length < 16) return null;
  return createHmac('sha256', k).update('watchtower-guards-v1').digest();
}

export const sign = (key: Buffer, g: Parameters<typeof canonical>[0]) => createHmac('sha256', key).update(canonical(g)).digest('base64url');

export function signed(key: Buffer | null, g: Guard): boolean {
  if (key === null || g.signature === null) return false;
  const want = Buffer.from(sign(key, g));
  const got = Buffer.from(g.signature);
  return want.length === got.length && timingSafeEqual(want, got);
}

// ── Decisions ───────────────────────────────────────────────────────────

export interface Decision {
  decision: 'allow' | 'ask' | 'deny';
  /** Every guard that matched, and what it did. */
  hits: Array<{ guard_id: string; mode: GuardMode; effect: 'blocked' | 'asked' | 'observed' | 'unsigned' | 'bypassed' }>;
  reason: string | null;
  guard_id: string | null;
}

/**
 * The strongest matching guard wins: deny over ask over observe. A guard
 * whose signature does not verify is logged, never enforced. A bypass
 * (the human turned guards off for this call) allows and is logged.
 */
export function decide(guards: Guard[], call: ToolCall, opts: { key: Buffer | null; project: string | null; bypass?: boolean; enforce?: boolean }): Decision {
  const live = guards.filter((g) => g.disabled_at === null && (g.project_slug === null || g.project_slug === opts.project));
  const hit = live.filter((g) => matches(g, call));
  const hits: Decision['hits'] = [];
  let winner: Guard | null = null;
  const rank = { observe: 0, ask: 1, deny: 2 } as const;
  for (const g of hit) {
    const ok = signed(opts.key, g);
    let effect: Decision['hits'][number]['effect'];
    if (g.mode === 'observe') effect = 'observed';
    else if (!ok) effect = 'unsigned';
    else if (opts.bypass === true || opts.enforce === false) effect = 'bypassed';
    else effect = g.mode === 'deny' ? 'blocked' : 'asked';
    hits.push({ guard_id: g.id, mode: g.mode, effect });
    if ((effect === 'blocked' || effect === 'asked') && (winner === null || rank[g.mode] > rank[winner.mode])) winner = g;
  }
  if (winner === null) return { decision: 'allow', hits, reason: null, guard_id: null };
  return {
    decision: winner.mode === 'deny' ? 'deny' : 'ask',
    hits,
    reason: `Watchtower guard [wt:g${winner.id.replace(/-/g, '').slice(0, 8)}]: ${winner.reason}`,
    guard_id: winner.id,
  };
}
