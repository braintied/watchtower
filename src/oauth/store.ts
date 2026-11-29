/** OAuth storage over PostgREST. Only hashes of secrets are written. */

import { queryWatchtower } from '../lib/db.js';
import { ACCESS_TTL_S, CODE_TTL_S, REFRESH_TTL_S, hashSecret, newSecret, type ClientInfo, type Scope } from './core.js';

const iso = (s: number) => new Date(Date.now() + s * 1000).toISOString();

function must<T>(r: { data: T; error: { message: string } | null }, what: string): T {
  if (r.error !== null) throw new Error(`${what}: ${r.error.message}`);
  return r.data;
}

export async function getClient(clientId: string): Promise<(ClientInfo & { fetched_at: string }) | null> {
  const r = await queryWatchtower('oauth_clients').select('client_id, kind, client_name, redirect_uris, fetched_at').eq('client_id', clientId).maybeSingle();
  return must(r, 'oauth client') as (ClientInfo & { fetched_at: string }) | null;
}

export async function saveClient(c: ClientInfo): Promise<void> {
  must(await queryWatchtower('oauth_clients').upsert({ ...c, fetched_at: new Date().toISOString() }, { onConflict: 'client_id' }), 'save oauth client');
}

export interface Grant {
  id: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  scope: Scope[];
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export async function createGrantAndCode(g: { client_id: string; client_name: string; redirect_uri: string; scope: Scope[]; code_challenge: string; resource: string }): Promise<string> {
  const grant = must(await queryWatchtower('oauth_grants').insert({ client_id: g.client_id, client_name: g.client_name, redirect_uri: g.redirect_uri, scope: g.scope }).select('id').single(), 'create grant') as { id: string };
  const code = newSecret('wtc');
  must(
    await queryWatchtower('oauth_codes').insert({ code_hash: hashSecret(code), grant_id: grant.id, client_id: g.client_id, redirect_uri: g.redirect_uri, code_challenge: g.code_challenge, resource: g.resource, expires_at: iso(CODE_TTL_S) }),
    'create code',
  );
  return code;
}

export interface CodeRow {
  grant_id: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  resource: string;
  expires_at: string;
  used_at: string | null;
}

/** Marks the code used. Returns the row as it was, or null. */
export async function takeCode(code: string): Promise<CodeRow | null> {
  const h = hashSecret(code);
  const row = must(await queryWatchtower('oauth_codes').select('grant_id, client_id, redirect_uri, code_challenge, resource, expires_at, used_at').eq('code_hash', h).maybeSingle(), 'read code') as CodeRow | null;
  if (row === null) return null;
  if (row.used_at === null) must(await queryWatchtower('oauth_codes').update({ used_at: new Date().toISOString() }).eq('code_hash', h).is('used_at', null), 'use code');
  return row;
}

export async function issueTokens(grantId: string): Promise<{ access_token: string; refresh_token: string; expires_in: number }> {
  const access = newSecret('wta');
  const refresh = newSecret('wtr');
  must(
    await queryWatchtower('oauth_tokens').insert([
      { token_hash: hashSecret(access), grant_id: grantId, kind: 'access', expires_at: iso(ACCESS_TTL_S) },
      { token_hash: hashSecret(refresh), grant_id: grantId, kind: 'refresh', expires_at: iso(REFRESH_TTL_S) },
    ]),
    'issue tokens',
  );
  return { access_token: access, refresh_token: refresh, expires_in: ACCESS_TTL_S };
}

export interface TokenRow {
  grant_id: string;
  kind: 'access' | 'refresh';
  expires_at: string;
  used_at: string | null;
  grant: Grant;
}

export async function findToken(token: string): Promise<TokenRow | null> {
  const r = await queryWatchtower('oauth_tokens').select('grant_id, kind, expires_at, used_at, grant:oauth_grants(*)').eq('token_hash', hashSecret(token)).maybeSingle();
  return must(r, 'read token') as unknown as TokenRow | null;
}

export async function markRefreshUsed(token: string): Promise<boolean> {
  const r = await queryWatchtower('oauth_tokens').update({ used_at: new Date().toISOString() }).eq('token_hash', hashSecret(token)).is('used_at', null).select('token_hash');
  return (must(r, 'rotate refresh') as unknown[] | null ?? []).length === 1;
}

export async function revokeGrant(id: string): Promise<boolean> {
  const r = await queryWatchtower('oauth_grants').update({ revoked_at: new Date().toISOString() }).eq('id', id).is('revoked_at', null).select('id');
  await queryWatchtower('oauth_tokens').delete().eq('grant_id', id);
  return (must(r, 'revoke grant') as unknown[] | null ?? []).length === 1;
}

export async function touchGrant(id: string): Promise<void> {
  await queryWatchtower('oauth_grants').update({ last_used_at: new Date().toISOString() }).eq('id', id);
}

export async function listGrants(): Promise<Grant[]> {
  return (must(await queryWatchtower('oauth_grants').select('*').order('created_at', { ascending: false }).limit(200), 'list grants') ?? []) as Grant[];
}
