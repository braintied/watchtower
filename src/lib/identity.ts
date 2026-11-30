/**
 * Who is making this request, for team scopes.
 *
 * Set by the auth middleware for the life of one request (AsyncLocalStorage),
 * read by the service. Outside a request (the CLI's own process, Inngest
 * functions, tests) there is no identity, which means solo behaviour.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

export interface Identity {
  kind: 'owner' | 'member';
  /** null for the owner. */
  member_id: string | null;
  name: string;
}

const als = new AsyncLocalStorage<Identity>();

export function withIdentity<T>(id: Identity, fn: () => T): T {
  return als.run(id, fn);
}

export function currentIdentity(): Identity | null {
  return als.getStore() ?? null;
}

export const OWNER: Identity = { kind: 'owner', member_id: null, name: 'owner' };

/** The key a person's private data is filed under: 'owner' or a member id. */
export function viewerKey(id: Identity | null): string {
  return id === null || id.kind === 'owner' ? 'owner' : id.member_id!;
}
