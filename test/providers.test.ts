import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EMBED_DIM, fitDimensions, getEmbedder, resolveEmbedProviderName, toPgVector } from '../src/providers/embed.js';
import { getLlm, resolveLlmProviderName, stripFences } from '../src/providers/llm.js';

test('no keys means no model is ever called', () => {
  assert.equal(resolveLlmProviderName({}), 'none');
  assert.equal(resolveEmbedProviderName({}), 'none');
  assert.equal(getLlm({}), null);
  assert.equal(getEmbedder({}), null);
});

test('provider defaults follow the keys that are set, explicit wins', () => {
  assert.equal(resolveLlmProviderName({ ANTHROPIC_API_KEY: 'k' }), 'anthropic');
  assert.equal(resolveLlmProviderName({ OPENAI_API_KEY: 'k' }), 'openai');
  assert.equal(resolveLlmProviderName({ ANTHROPIC_API_KEY: 'k', WATCHTOWER_LLM_PROVIDER: 'ollama' }), 'ollama');
  assert.equal(resolveLlmProviderName({ ANTHROPIC_API_KEY: 'k', WATCHTOWER_LLM_PROVIDER: 'none' }), 'none');
  assert.equal(resolveEmbedProviderName({ VOYAGE_API_KEY: 'k', OPENAI_API_KEY: 'k' }), 'voyage');
  assert.throws(() => resolveLlmProviderName({ WATCHTOWER_LLM_PROVIDER: 'gpt' }), /not one of/);
  assert.equal(getLlm({ WATCHTOWER_LLM_PROVIDER: 'ollama' })?.model, 'llama3.2');
  assert.equal(getEmbedder({ WATCHTOWER_EMBED_PROVIDER: 'ollama' })?.id, 'ollama:nomic-embed-text');
  assert.equal(getLlm({ WATCHTOWER_LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k' })?.model, 'claude-haiku-5-5');
});

test('zero padding preserves cosine similarity exactly', () => {
  const a = [0.1, 0.7, -0.2];
  const b = [0.3, 0.1, 0.9];
  const cos = (x: number[], y: number[]) => {
    const dot = x.reduce((s, v, i) => s + v * (y[i] ?? 0), 0);
    return dot / (Math.hypot(...x) * Math.hypot(...y));
  };
  const pa = fitDimensions(a, false);
  const pb = fitDimensions(b, false);
  assert.equal(pa.length, EMBED_DIM);
  assert.ok(Math.abs(cos(a, b) - cos(pa, pb)) < 1e-12);
});

test('wider vectors are refused unless truncation is declared safe', () => {
  const wide = Array.from({ length: 1536 }, (_, i) => (i % 7) / 7);
  assert.throws(() => fitDimensions(wide, false), /1536 dimensions/);
  const cut = fitDimensions(wide, true);
  assert.equal(cut.length, EMBED_DIM);
  assert.ok(Math.abs(Math.hypot(...cut) - 1) < 1e-9, 're-normalized');
});

test('openai-compatible embedder asks for 1024 dims and sorts by index', async () => {
  const calls: unknown[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] }), { status: 200 });
  }) as typeof fetch;
  try {
    const e = getEmbedder({ WATCHTOWER_EMBED_PROVIDER: 'openai', OPENAI_API_KEY: 'k' });
    const out = await e!.embed(['a', 'b'], 'document');
    assert.deepEqual((calls[0] as { dimensions: number }).dimensions, 1024);
    assert.equal(out[0]?.[0], 1);
    assert.equal(out[1]?.[1], 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('openai-compatible json() validates with zod', async () => {
  const { z } = await import('zod');
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: '```json\n{"title":"x"}\n```' } }] }), { status: 200 })) as unknown as typeof fetch;
  try {
    const llm = getLlm({ WATCHTOWER_LLM_PROVIDER: 'ollama' })!;
    assert.deepEqual(await llm.json('s', 'p', z.object({ title: z.string() })), { title: 'x' });
    await assert.rejects(llm.json('s', 'p', z.object({ count: z.number() })));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('helpers', () => {
  assert.equal(stripFences('```json\n{"a":1}\n```'), '{"a":1}');
  assert.equal(toPgVector([1, 2.5]), '[1,2.5]');
});
