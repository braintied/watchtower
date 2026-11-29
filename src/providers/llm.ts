/**
 * Pluggable text model for the optional analyzer.
 *
 * Capture never calls this. The brain's deterministic extractor never
 * calls this. Only the analyzer does, and only when a provider is
 * configured.
 *
 *   WATCHTOWER_LLM_PROVIDER  anthropic | openai | ollama | none
 *                            default: anthropic if ANTHROPIC_API_KEY is set,
 *                            else openai if OPENAI_API_KEY is set, else none
 *   WATCHTOWER_LLM_MODEL     model id (defaults below)
 *   WATCHTOWER_LLM_BASE_URL  OpenAI-compatible base URL (OpenRouter, vLLM,
 *                            LM Studio, LiteLLM, Ollama, ...)
 *   WATCHTOWER_LLM_API_KEY   key for the OpenAI-compatible endpoint
 *                            (falls back to OPENAI_API_KEY)
 *
 * `openai` means "speaks /v1/chat/completions", not "is OpenAI".
 */

import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';

export type LlmProviderName = 'anthropic' | 'openai' | 'ollama' | 'none';

export interface LlmProvider {
  readonly name: LlmProviderName;
  readonly model: string;
  /** Free text. */
  text(system: string, prompt: string, maxTokens?: number): Promise<string>;
  /** Structured output, validated by `schema` whatever the provider promised. */
  json<T>(system: string, prompt: string, schema: z.ZodType<T>, maxTokens?: number): Promise<T>;
}

const DEFAULT_MODELS: Record<Exclude<LlmProviderName, 'none'>, string> = {
  anthropic: 'claude-haiku-5-5',
  openai: 'gpt-4.1-mini',
  ollama: 'llama3.2',
};

const DEFAULT_BASE_URLS: Record<'openai' | 'ollama', string> = {
  openai: 'https://api.openai.com/v1',
  ollama: 'http://localhost:11434/v1',
};

function env(name: string, e: NodeJS.ProcessEnv): string | undefined {
  const v = e[name];
  return v === undefined || v.trim() === '' ? undefined : v.trim();
}

export function resolveLlmProviderName(e: NodeJS.ProcessEnv = process.env): LlmProviderName {
  const explicit = env('WATCHTOWER_LLM_PROVIDER', e)?.toLowerCase();
  if (explicit !== undefined) {
    if (explicit === 'anthropic' || explicit === 'openai' || explicit === 'ollama' || explicit === 'none') return explicit;
    throw new Error(`WATCHTOWER_LLM_PROVIDER=${explicit} is not one of anthropic, openai, ollama, none`);
  }
  if (env('ANTHROPIC_API_KEY', e) !== undefined) return 'anthropic';
  if (env('OPENAI_API_KEY', e) !== undefined || env('WATCHTOWER_LLM_API_KEY', e) !== undefined) return 'openai';
  return 'none';
}

/** Strip ```json fences some models still add around JSON. */
export function stripFences(raw: string): string {
  const t = raw.trim();
  const m = /^```[\w-]*\n([\s\S]*?)\n?```$/.exec(t);
  return (m?.[1] ?? t).trim();
}

class AnthropicProvider implements LlmProvider {
  readonly name = 'anthropic' as const;
  private readonly client: Anthropic;
  constructor(readonly model: string) {
    this.client = new Anthropic();
  }

  async text(system: string, prompt: string, maxTokens = 1024): Promise<string> {
    const res = await this.client.messages.create({
      model: this.model,
      max_tokens: maxTokens,
      // A cached system prompt makes repeated analyzer calls cheap.
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: prompt }],
      output_config: { effort: 'low' },
    });
    const block = res.content.find((b) => b.type === 'text');
    if (block === undefined || block.type !== 'text') throw new Error('Anthropic returned no text block');
    return block.text;
  }

  async json<T>(system: string, prompt: string, schema: z.ZodType<T>, maxTokens = 2048): Promise<T> {
    const res = await this.client.messages.parse({
      model: this.model,
      max_tokens: maxTokens,
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: prompt }],
      output_config: { effort: 'low', format: zodOutputFormat(schema) },
    });
    // Validate again: the helper's type is a promise, not a proof.
    return schema.parse(res.parsed_output);
  }
}

const ChatResponseSchema = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable() }) })).min(1),
});

class OpenAiCompatibleProvider implements LlmProvider {
  constructor(
    readonly name: 'openai' | 'ollama',
    readonly model: string,
    private readonly baseUrl: string,
    private readonly apiKey: string | undefined,
  ) {}

  private async chat(body: Record<string, unknown>): Promise<string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey !== undefined) headers.Authorization = `Bearer ${this.apiKey}`;
    const res = await fetch(`${this.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: this.model, ...body }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`${this.name} chat error ${res.status}: ${detail.slice(0, 300)}`);
    }
    const parsed = ChatResponseSchema.parse(await res.json());
    return parsed.choices[0]?.message.content ?? '';
  }

  text(system: string, prompt: string, maxTokens = 1024): Promise<string> {
    return this.chat({
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
    });
  }

  async json<T>(system: string, prompt: string, schema: z.ZodType<T>, maxTokens = 2048): Promise<T> {
    const jsonSchema = z.toJSONSchema(schema, { target: 'draft-7' });
    const raw = await this.chat({
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: `${system}\n\nReply with JSON only, matching this JSON Schema:\n${JSON.stringify(jsonSchema)}` },
        { role: 'user', content: prompt },
      ],
      response_format: { type: 'json_schema', json_schema: { name: 'output', schema: jsonSchema, strict: false } },
    });
    return schema.parse(JSON.parse(stripFences(raw)));
  }
}

let cached: LlmProvider | null | undefined;

/** The configured provider, or null for `none`. */
export function getLlm(e: NodeJS.ProcessEnv = process.env): LlmProvider | null {
  if (e === process.env && cached !== undefined) return cached;
  const name = resolveLlmProviderName(e);
  let provider: LlmProvider | null = null;
  if (name === 'anthropic') {
    provider = new AnthropicProvider(env('WATCHTOWER_LLM_MODEL', e) ?? DEFAULT_MODELS.anthropic);
  } else if (name === 'openai' || name === 'ollama') {
    provider = new OpenAiCompatibleProvider(
      name,
      env('WATCHTOWER_LLM_MODEL', e) ?? DEFAULT_MODELS[name],
      env('WATCHTOWER_LLM_BASE_URL', e) ?? DEFAULT_BASE_URLS[name],
      env('WATCHTOWER_LLM_API_KEY', e) ?? (name === 'openai' ? env('OPENAI_API_KEY', e) : undefined),
    );
  }
  if (e === process.env) cached = provider;
  return provider;
}
