/**
 * Pluggable embeddings, stored in one fixed-width column.
 *
 *   WATCHTOWER_EMBED_PROVIDER  voyage | openai | ollama | none
 *                              default: voyage if VOYAGE_API_KEY is set,
 *                              else openai if OPENAI_API_KEY is set, else none
 *   WATCHTOWER_EMBED_MODEL     model id (defaults below)
 *   WATCHTOWER_EMBED_BASE_URL  OpenAI-compatible base URL
 *   WATCHTOWER_EMBED_API_KEY   key for that endpoint (falls back to OPENAI_API_KEY)
 *
 * Every vector is stored as vector(1024), the width migration 001 chose
 * and pgvector's HNSW index needs fixed. Providers that can emit 1024
 * natively (Voyage `output_dimension`, OpenAI `dimensions`, both
 * Matryoshka) are asked to. Narrower models (nomic-embed-text, 768) are
 * zero-padded: padding with zeros leaves the dot product and both norms
 * unchanged, so cosine similarity between two padded vectors is exactly
 * the model's own. Wider vectors are refused unless
 * WATCHTOWER_EMBED_TRUNCATE=1 says the model is Matryoshka-trained.
 *
 * Every row records `embedding_model`. Search filters on it, because
 * vectors from two models are not comparable, even at the same width.
 */

import { z } from 'zod';

export const EMBED_DIM = 1024;

export type EmbedProviderName = 'voyage' | 'openai' | 'ollama' | 'none';
export type EmbedInput = 'query' | 'document';

export interface EmbedProvider {
  readonly name: EmbedProviderName;
  readonly model: string;
  /** `provider:model`, stored on every row. */
  readonly id: string;
  embed(texts: string[], input: EmbedInput): Promise<number[][]>;
}

const DEFAULT_MODELS: Record<Exclude<EmbedProviderName, 'none'>, string> = {
  voyage: 'voyage-4-large',
  openai: 'text-embedding-3-small',
  ollama: 'nomic-embed-text',
};

function env(name: string, e: NodeJS.ProcessEnv): string | undefined {
  const v = e[name];
  return v === undefined || v.trim() === '' ? undefined : v.trim();
}

export function resolveEmbedProviderName(e: NodeJS.ProcessEnv = process.env): EmbedProviderName {
  const explicit = env('WATCHTOWER_EMBED_PROVIDER', e)?.toLowerCase();
  if (explicit !== undefined) {
    if (explicit === 'voyage' || explicit === 'openai' || explicit === 'ollama' || explicit === 'none') return explicit;
    throw new Error(`WATCHTOWER_EMBED_PROVIDER=${explicit} is not one of voyage, openai, ollama, none`);
  }
  if (env('VOYAGE_API_KEY', e) !== undefined) return 'voyage';
  if (env('OPENAI_API_KEY', e) !== undefined || env('WATCHTOWER_EMBED_API_KEY', e) !== undefined) return 'openai';
  return 'none';
}

/** Fit a vector to EMBED_DIM: pad narrower, truncate-and-renormalize wider (Matryoshka only). */
export function fitDimensions(v: number[], allowTruncate: boolean): number[] {
  if (v.length === EMBED_DIM) return v;
  if (v.length < EMBED_DIM) return v.concat(new Array<number>(EMBED_DIM - v.length).fill(0));
  if (!allowTruncate) {
    throw new Error(
      `embedding has ${v.length} dimensions; Watchtower stores ${EMBED_DIM}. Pick a model or dimension setting that emits ${EMBED_DIM} or fewer, or set WATCHTOWER_EMBED_TRUNCATE=1 if the model is Matryoshka-trained`,
    );
  }
  const cut = v.slice(0, EMBED_DIM);
  const norm = Math.sqrt(cut.reduce((s, x) => s + x * x, 0));
  return norm === 0 ? cut : cut.map((x) => x / norm);
}

const DataSchema = z.object({ data: z.array(z.object({ embedding: z.array(z.number()), index: z.number().optional() })) });

async function postJson(url: string, key: string | undefined, body: unknown): Promise<z.infer<typeof DataSchema>> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (key !== undefined) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`embedding API ${res.status}: ${detail.slice(0, 300)}`);
  }
  const parsed = DataSchema.parse(await res.json());
  // Some servers return rows out of order; `index` is authoritative.
  if (parsed.data.every((d) => d.index !== undefined)) parsed.data.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  return parsed;
}

class HttpEmbedProvider implements EmbedProvider {
  readonly id: string;
  constructor(
    readonly name: Exclude<EmbedProviderName, 'none'>,
    readonly model: string,
    private readonly baseUrl: string,
    private readonly apiKey: string | undefined,
    private readonly allowTruncate: boolean,
  ) {
    this.id = `${name}:${model}`;
  }

  async embed(texts: string[], input: EmbedInput): Promise<number[][]> {
    if (texts.length === 0) return [];
    const out: number[][] = [];
    // Batch to stay under every provider's per-request limits.
    for (let i = 0; i < texts.length; i += 64) {
      const batch = texts.slice(i, i + 64);
      let body: Record<string, unknown>;
      if (this.name === 'voyage') {
        body = { model: this.model, input: batch, input_type: input, output_dimension: EMBED_DIM };
      } else if (this.name === 'openai') {
        body = { model: this.model, input: batch, dimensions: EMBED_DIM };
      } else {
        // nomic-embed-text was trained with task prefixes.
        const prefix = this.model.startsWith('nomic-embed') ? (input === 'query' ? 'search_query: ' : 'search_document: ') : '';
        body = { model: this.model, input: batch.map((t) => prefix + t) };
      }
      const res = await postJson(`${this.baseUrl.replace(/\/+$/, '')}/embeddings`, this.apiKey, body);
      for (const d of res.data) out.push(fitDimensions(d.embedding, this.allowTruncate));
    }
    if (out.length !== texts.length) throw new Error(`embedding API returned ${out.length} vectors for ${texts.length} inputs`);
    return out;
  }
}

let cached: EmbedProvider | null | undefined;

/** The configured embedder, or null for `none`. */
export function getEmbedder(e: NodeJS.ProcessEnv = process.env): EmbedProvider | null {
  if (e === process.env && cached !== undefined) return cached;
  const name = resolveEmbedProviderName(e);
  let provider: EmbedProvider | null = null;
  const truncate = env('WATCHTOWER_EMBED_TRUNCATE', e) === '1';
  const model = env('WATCHTOWER_EMBED_MODEL', e);
  if (name === 'voyage') {
    provider = new HttpEmbedProvider('voyage', model ?? DEFAULT_MODELS.voyage, env('WATCHTOWER_EMBED_BASE_URL', e) ?? 'https://api.voyageai.com/v1', env('VOYAGE_API_KEY', e), truncate);
  } else if (name === 'openai') {
    provider = new HttpEmbedProvider('openai', model ?? DEFAULT_MODELS.openai, env('WATCHTOWER_EMBED_BASE_URL', e) ?? 'https://api.openai.com/v1', env('WATCHTOWER_EMBED_API_KEY', e) ?? env('OPENAI_API_KEY', e), truncate);
  } else if (name === 'ollama') {
    provider = new HttpEmbedProvider('ollama', model ?? DEFAULT_MODELS.ollama, env('WATCHTOWER_EMBED_BASE_URL', e) ?? 'http://localhost:11434/v1', env('WATCHTOWER_EMBED_API_KEY', e), truncate);
  }
  if (e === process.env) cached = provider;
  return provider;
}

/** pgvector text form. */
export function toPgVector(v: number[]): string {
  return `[${v.join(',')}]`;
}
