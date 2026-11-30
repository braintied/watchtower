/** Team members: tokens (hashes only), and whether team mode is on. */

import { createHash, randomBytes } from 'node:crypto';
import { queryWatchtower } from '../lib/db.js';

export interface Member {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

const hash = (t: string) => createHash('sha256').update(t).digest('hex');

export async function addMember(name: string): Promise<{ member: Member; token: string }> {
  const clean = name.replace(/[\p{Cc}\p{Cf}<>]/gu, '').trim().slice(0, 80);
  if (clean === '') throw new Error('a member needs a name');
  const token = `wtm_${randomBytes(32).toString('base64url')}`;
  const { data, error } = await queryWatchtower('members').insert({ name: clean, token_hash: hash(token) }).select('id, name, created_at, last_used_at, revoked_at').single();
  if (error !== null) throw new Error(`add member failed: ${error.message}`);
  invalidate();
  return { member: data as Member, token };
}

export async function listMembers(): Promise<Member[]> {
  const { data, error } = await queryWatchtower('members').select('id, name, created_at, last_used_at, revoked_at').order('created_at');
  if (error !== null) throw new Error(`list members failed: ${error.message}`);
  return (data ?? []) as Member[];
}

export async function revokeMember(id: string): Promise<boolean> {
  const { data, error } = await queryWatchtower('members').update({ revoked_at: new Date().toISOString() }).eq('id', id).is('revoked_at', null).select('id');
  if (error !== null) throw new Error(`revoke member failed: ${error.message}`);
  invalidate();
  return (data ?? []).length === 1;
}

// Cached briefly: every request asks.
let cache: { at: number; byHash: Map<string, Member>; active: number } | null = null;
const TTL_MS = 30_000;

function invalidate(): void {
  cache = null;
}

async function load(): Promise<NonNullable<typeof cache>> {
  if (cache !== null && Date.now() - cache.at < TTL_MS) return cache;
  const { data, error } = await queryWatchtower('members').select('id, name, token_hash, created_at, last_used_at, revoked_at').is('revoked_at', null);
  if (error !== null) throw new Error(`members failed: ${error.message}`);
  const rows = (data ?? []) as Array<Member & { token_hash: string }>;
  cache = { at: Date.now(), byHash: new Map(rows.map((r) => [r.token_hash, r])), active: rows.length };
  return cache;
}

/** Is any member active? Then private data is filtered per person. */
export async function teamMode(): Promise<boolean> {
  return (await load().catch(() => ({ active: 0 }))).active > 0;
}

export async function memberForToken(token: string): Promise<Member | null> {
  if (!token.startsWith('wtm_')) return null;
  const m = (await load()).byHash.get(hash(token)) ?? null;
  if (m !== null && (m.last_used_at === null || Date.now() - Date.parse(m.last_used_at) > 5 * 60_000)) {
    m.last_used_at = new Date().toISOString();
    void queryWatchtower('members').update({ last_used_at: m.last_used_at }).eq('id', m.id);
  }
  return m;
}

export function resetMemberCache(): void {
  invalidate();
}
