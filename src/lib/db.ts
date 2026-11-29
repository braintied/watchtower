/**
 * Database client for Watchtower.
 *
 * Talks to PostgREST, scoped to the `watchtower` schema.
 *
 * SUPABASE_URL is a project root: the REST API lives at
 * `${SUPABASE_URL}/rest/v1`, which is where @supabase/supabase-js and
 * every hosted Supabase project put it. A bare PostgREST (the `rest`
 * container in docker-compose.yml, or your own) serves at `/`, so it
 * is named with WATCHTOWER_REST_URL instead. Measured 2026-10-15 on a
 * fresh clone: with only SUPABASE_URL=http://rest:3000 every insert
 * went to /rest/v1/coding_sessions, PostgREST answered 404, and no
 * session was ever stored.
 */

import { PostgrestClient } from '@supabase/postgrest-js';

export function restUrl(env: { rest?: string; supabase?: string }): string {
  if (env.rest !== undefined && env.rest !== '') return env.rest.replace(/\/+$/, '');
  if (env.supabase !== undefined && env.supabase !== '') {
    return `${env.supabase.replace(/\/+$/, '')}/rest/v1`;
  }
  throw new Error('no REST URL');
}

/**
 * Throws the same errors the server always threw at start when the
 * database is not configured. Called by src/index.ts at boot, so a
 * misconfigured server still fails fast; modules that only import this
 * file (tests, the MCP stdio client) no longer crash on import.
 */
export function assertDbConfigured(e: NodeJS.ProcessEnv = process.env): void {
  const rest = e.WATCHTOWER_REST_URL;
  const supabase = e.SUPABASE_URL;
  if ((rest === undefined || rest === '') && (supabase === undefined || supabase === '')) {
    throw new Error('SUPABASE_URL (a Supabase project) or WATCHTOWER_REST_URL (a bare PostgREST) is required');
  }
  const key = e.SUPABASE_SERVICE_KEY;
  if (key === undefined || key === '') {
    throw new Error('SUPABASE_SERVICE_KEY is required');
  }
}

let client: PostgrestClient<any, any, 'watchtower'> | null = null;

function getClient(): PostgrestClient<any, any, 'watchtower'> {
  if (client !== null) return client;
  assertDbConfigured();
  const key = process.env.SUPABASE_SERVICE_KEY ?? '';
  client = new PostgrestClient(restUrl({ rest: process.env.WATCHTOWER_REST_URL, supabase: process.env.SUPABASE_URL }), {
    schema: 'watchtower',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
    },
  });
  return client;
}

/**
 * Query helper that targets the watchtower schema.
 */
export function queryWatchtower(table: string) {
  return getClient().from(table);
}

/** Call a `watchtower.*` SQL function through PostgREST. */
export function rpcWatchtower(fn: string, args: Record<string, unknown>) {
  return getClient().rpc(fn, args);
}

/** Cheap liveness probe for /health?deep=1. */
export async function pingDb(): Promise<boolean> {
  const { error } = await getClient().from('coding_sessions').select('id', { head: true, count: 'planned' }).limit(1);
  return error === null;
}
