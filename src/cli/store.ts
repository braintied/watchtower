/**
 * `watchtower store`: publish lessons to a Managed Agents memory store and
 * ingest what agents wrote back. See src/stores/managed.ts.
 *
 * Needs ANTHROPIC_API_KEY (read by the SDK). Only this command does.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { BrainApi } from '../brain/service.js';
import { desiredFiles, ingestCandidates, planPublish, PREFIX, sha256, STORE_DESCRIPTION, type PublishPlan, type RemoteMemory } from '../stores/managed.js';

export interface StoreClient {
  list(prefix: string | null, full: boolean): AsyncIterable<RemoteMemory>;
  create(path: string, content: string): Promise<RemoteMemory>;
  update(id: string, content: string, expect: string): Promise<RemoteMemory>;
  remove(id: string, expect: string): Promise<void>;
}

export interface StoreState {
  /** store id -> path -> hash Watchtower last wrote */
  published: Record<string, Record<string, string>>;
  /** store id -> memory id -> hash already ingested */
  ingested: Record<string, Record<string, string>>;
}

export function storeStatePath(e: NodeJS.ProcessEnv = process.env): string {
  return path.join(e.XDG_STATE_HOME ?? path.join(homedir(), '.local', 'state'), 'watchtower', 'stores.json');
}

export function loadStoreState(file = storeStatePath()): StoreState {
  try {
    if (existsSync(file)) {
      const s = JSON.parse(readFileSync(file, 'utf8')) as Partial<StoreState>;
      return { published: s.published ?? {}, ingested: s.ingested ?? {} };
    }
  } catch {
    // A lost state file makes every Watchtower file look edited: publish then reports conflicts until --force.
  }
  return { published: {}, ingested: {} };
}

export function saveStoreState(s: StoreState, file = storeStatePath()): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.tmp`, JSON.stringify(s), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

/** The SDK, loaded only when this command runs. */
export async function sdkStoreClient(storeId: string): Promise<StoreClient> {
  if ((process.env.ANTHROPIC_API_KEY ?? '') === '' && (process.env.ANTHROPIC_AUTH_TOKEN ?? '') === '') {
    throw new Error('watchtower store needs ANTHROPIC_API_KEY (memory stores are an Anthropic API feature). Nothing else in Watchtower needs a key.');
  }
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const mem = new Anthropic().beta.memoryStores.memories;
  return {
    async *list(prefix, full) {
      for await (const item of mem.list(storeId, { ...(prefix !== null ? { path_prefix: prefix } : {}), view: full ? 'full' : 'basic' })) {
        if (item.type === 'memory') yield { id: item.id, path: item.path, content_sha256: item.content_sha256, content: item.content ?? null };
      }
    },
    async create(p, content) {
      const m = await mem.create(storeId, { path: p, content });
      return { id: m.id, path: m.path, content_sha256: m.content_sha256 };
    },
    async update(id, content, expect) {
      const m = await mem.update(id, { memory_store_id: storeId, content, precondition: { type: 'content_sha256', content_sha256: expect } });
      return { id: m.id, path: m.path, content_sha256: m.content_sha256 };
    },
    async remove(id, expect) {
      await mem.delete(id, { memory_store_id: storeId, expected_content_sha256: expect });
    },
  };
}

export async function createStore(name: string): Promise<string> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const s = await new Anthropic().beta.memoryStores.create({ name, description: STORE_DESCRIPTION, metadata: { created_by: 'watchtower' } });
  return s.id;
}

export interface PublishResult {
  plan: PublishPlan;
  failed: Array<{ path: string; error: string }>;
}

export async function publish(
  storeId: string,
  client: StoreClient,
  api: Pick<BrainApi, 'brief' | 'recall'>,
  opts: { projects: string[]; model?: string | null; force?: boolean; dryRun?: boolean; state: StoreState },
): Promise<PublishResult> {
  const projects = [];
  for (const project of opts.projects) {
    const brief = await api.brief({ project, model: opts.model ?? null, harness: 'managed-agents', reason: 'startup' });
    const { lessons } = await api.recall({ project, limit: 50, include_resolved: true, include_sessions: false });
    projects.push({ project, brief, lessons: lessons.filter((l) => l.scope === undefined || l.scope === 'project') });
  }
  const desired = desiredFiles(projects);
  const remote: RemoteMemory[] = [];
  for await (const m of client.list(`${PREFIX}/`, false)) remote.push(m);
  const last = (opts.state.published[storeId] ??= {});
  const plan = planPublish(desired, remote, last, { force: opts.force, projects: opts.projects });
  const failed: PublishResult['failed'] = [];
  if (opts.dryRun === true) return { plan, failed };
  const note = (p: string, e: unknown) => failed.push({ path: p, error: e instanceof Error ? e.message : String(e) });
  for (const c of plan.create) {
    try {
      const m = await client.create(c.path, c.content);
      last[c.path] = m.content_sha256;
    } catch (e) {
      note(c.path, e);
    }
  }
  for (const u of plan.update) {
    try {
      const m = await client.update(u.id, u.content, u.expect);
      last[u.path] = m.content_sha256;
    } catch (e) {
      note(u.path, e); // a 409 here means it changed between list and write: left alone
    }
  }
  for (const r of plan.remove) {
    try {
      await client.remove(r.id, r.expect);
      delete last[r.path];
    } catch (e) {
      note(r.path, e);
    }
  }
  // Files already identical count as ours from now on.
  for (const m of remote) if (desired.get(m.path) !== undefined && sha256(desired.get(m.path)!) === m.content_sha256) last[m.path] = m.content_sha256;
  return { plan, failed };
}

export async function ingest(
  storeId: string,
  client: StoreClient,
  api: Pick<BrainApi, 'addLesson'>,
  opts: { project: string | null; dryRun?: boolean; state: StoreState },
): Promise<{ recorded: number; refused: Array<{ path: string; error: string }>; skipped: number; candidates: number }> {
  const remote: RemoteMemory[] = [];
  for await (const m of client.list(null, true)) remote.push(m);
  const seen = (opts.state.ingested[storeId] ??= {});
  const { candidates, skipped } = ingestCandidates(remote, seen);
  const refused: Array<{ path: string; error: string }> = [];
  let recorded = 0;
  if (opts.dryRun !== true) {
    for (const c of candidates) {
      try {
        // origin "native": another tool's memory. Redaction and the injection
        // check run on the server; it never reaches a rules file unapproved.
        await api.addLesson({ project: opts.project, kind: c.kind, title: c.title, origin: 'native', agent: 'managed-agents' });
        recorded++;
      } catch (e) {
        refused.push({ path: c.path, error: e instanceof Error ? e.message : String(e) });
      }
      seen[c.memory_id] = c.sha;
    }
  }
  return { recorded, refused, skipped, candidates: candidates.length };
}
