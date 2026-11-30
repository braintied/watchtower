/** Server side of the gateway: store captured messages and request records. */

import { z } from 'zod';
import { queryWatchtower } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { currentIdentity } from '../lib/identity.js';
import { store, type Ingest } from '../otel/receiver.js';
import { CODING_SESSION_SOURCES } from '../types.js';
import type { GatewayMessage, GatewayRequestRecord } from './app.js';

export const GatewayEventsSchema = z.object({
  messages: z
    .array(
      z.object({
        session_key: z.string().max(300),
        source: z.enum(CODING_SESSION_SOURCES),
        project_slug: z.string().max(200).nullable(),
        model: z.string().max(200).nullable(),
        role: z.enum(['user', 'tool', 'tool_error']),
        content: z.string().max(10_000),
        tool_name: z.string().max(200).nullable(),
        at: z.string(),
        dedupe_key: z.string().max(100),
      }),
    )
    .max(500),
  request: z.object({
    session_key: z.string().max(300),
    project_slug: z.string().max(200).nullable(),
    source: z.string().max(60),
    upstream: z.string().max(60),
    shape: z.string().max(20),
    model: z.string().max(200).nullable(),
    status: z.number().int(),
    latency_ms: z.number().int(),
    input_tokens: z.number().int().nullable(),
    output_tokens: z.number().int().nullable(),
    tool_calls: z.number().int(),
    tool_errors: z.number().int(),
    injected_chars: z.number().int(),
    bench_run: z.string().max(64).nullable(),
    canary_hit: z.boolean(),
  }),
});

export async function recordGateway(messages: GatewayMessage[], request: GatewayRequestRecord, ingest: Ingest): Promise<void> {
  const { error } = await queryWatchtower('gateway_requests').insert(request);
  if (error !== null) logger.warn({ error: error.message }, '[Watchtower/Gateway] Could not record a request');
  if (messages.length === 0) return;
  try {
    await store(messages, ingest, 'gateway');
  } catch (e) {
    logger.warn({ error: (e as Error).message, who: currentIdentity()?.name }, '[Watchtower/Gateway] Could not store captured messages');
  }
}
