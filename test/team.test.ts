import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { teamConfig, visibleTo } from '../src/brain/team.js';
import { identityAuth, requireOwner } from '../src/api/auth.js';
import { currentIdentity, viewerKey } from '../src/lib/identity.js';

const S = (sources: string[], approved: string | null = null) => ({ lesson_id: 'l', sources, approved_at: approved });

test('the evidence gate: approved, own, owner-backed, or two people', () => {
  assert.equal(visibleTo('bob', S(['alice'])), false, 'one other person is not enough');
  assert.equal(visibleTo('bob', S(['alice', 'carol'])), true, 'two people');
  assert.equal(visibleTo('bob', S(['bob'])), true, 'your own');
  assert.equal(visibleTo('bob', S(['owner'])), true, 'the owner runs the server');
  assert.equal(visibleTo('bob', S(['alice'], '2026-11-30T00:00:00Z')), true, 'approved');
  assert.equal(visibleTo('bob', S(['alice', 'alice'])), false, 'one person counted once');
  assert.equal(visibleTo('bob', undefined), false);
  assert.equal(visibleTo('bob', S(['alice']), 1), true, 'configurable');
  assert.deepEqual(teamConfig({}), { minSources: 2, dailyLessons: 50 });
  assert.deepEqual(teamConfig({ WATCHTOWER_TEAM_MIN_SOURCES: '3', WATCHTOWER_MEMBER_DAILY_LESSONS: 'x' }), { minSources: 3, dailyLessons: 50 });
});

test('identityAuth: owner token, member token, open localhost, 401 otherwise; requireOwner', async () => {
  const lookup = async (t: string) => (t === 'wtm_alice' ? { id: '11111111-1111-4111-8111-111111111111', name: 'alice' } : null);
  const app = (token: string | undefined) => {
    const a = new Hono();
    a.use('*', identityAuth(token, lookup));
    a.get('/who', (c) => c.json({ ...currentIdentity(), key: viewerKey(currentIdentity()) }));
    a.post('/admin', requireOwner, (c) => c.text('ok'));
    return a;
  };
  const get = (a: Hono, p: string, auth?: string, method = 'GET') => a.request(p, { method, headers: auth !== undefined ? { Authorization: `Bearer ${auth}` } : {} });

  const locked = app('owner-secret');
  assert.deepEqual(await (await get(locked, '/who', 'owner-secret')).json(), { kind: 'owner', member_id: null, name: 'owner', key: 'owner' });
  const alice = (await (await get(locked, '/who', 'wtm_alice')).json()) as { kind: string; key: string };
  assert.equal(alice.kind, 'member');
  assert.equal(alice.key, '11111111-1111-4111-8111-111111111111');
  assert.equal((await get(locked, '/who')).status, 401);
  assert.equal((await get(locked, '/who', 'wtm_mallory')).status, 401);
  assert.equal((await get(locked, '/admin', 'wtm_alice', 'POST')).status, 403);
  assert.equal((await get(locked, '/admin', 'owner-secret', 'POST')).status, 200);

  const open = app(undefined);
  assert.equal(((await (await get(open, '/who')).json()) as { kind: string }).kind, 'owner');
  assert.equal(((await (await get(open, '/who', 'wtm_alice')).json()) as { kind: string }).kind, 'member');
  assert.equal(currentIdentity(), null, 'no identity outside a request');
});
