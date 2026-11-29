/**
 * Handlers for Anthropic's memory tool, served by a Watchtower server.
 *
 *   import { betaMemoryTool } from '@anthropic-ai/sdk/helpers/beta/memory';
 *   import { httpBrain, watchtowerMemory } from '@braintied/watchtower-capture';
 *
 *   const memory = betaMemoryTool(watchtowerMemory(httpBrain(), { project: 'my-repo', model }));
 *   await client.beta.messages.toolRunner({ model, tools: [memory], ... });
 *
 * Works without the SDK too: each handler takes the tool input and
 * returns the tool result text, and throws for an is_error result.
 */

import type { BrainApi } from './service.js';
import { MEMORY_COMMANDS, type MemoryCommand } from './memory-tool.js';

export interface MemoryContext {
  project: string | null;
  /** The model the agent runs on, so BRIEF.md follows its gating profile. */
  model?: string | null;
  harness?: string | null;
  session_key?: string | null;
}

type Handlers = { [K in MemoryCommand['command']]: (input: Extract<MemoryCommand, { command: K }>) => Promise<string> };

export function watchtowerMemory(brain: Pick<BrainApi, 'memory'>, ctx: MemoryContext): Handlers {
  const run = async (command: MemoryCommand): Promise<string> => {
    const r = await brain.memory({ project: ctx.project, model: ctx.model ?? null, harness: ctx.harness ?? 'anthropic-api', session_key: ctx.session_key ?? null, command });
    if (r.is_error) throw new Error(r.text);
    return r.text;
  };
  return Object.fromEntries(MEMORY_COMMANDS.map((c) => [c, run])) as unknown as Handlers;
}
