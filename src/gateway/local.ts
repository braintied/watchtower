/**
 * `watchtower gateway`: the gateway as a local process.
 *
 * Same code as the server's /gateway mount. It binds to 127.0.0.1, so the
 * only clients are on this machine, and reports what it captures to the
 * Watchtower server with this machine's token, like a hook would.
 */

import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type { BrainApi } from '../brain/service.js';
import { createGateway, gatewayConfig, type GatewayDeps } from './app.js';

export interface LocalGatewayOptions {
  port: number;
  host?: string;
  base: string;
  token?: string;
  api: Pick<BrainApi, 'brief'>;
  overrides?: Partial<GatewayDeps>;
}

export function startLocalGateway(o: LocalGatewayOptions): Promise<{ port: number; close(): Promise<void> }> {
  const host = o.host ?? '127.0.0.1';
  if (!['127.0.0.1', 'localhost', '::1'].includes(host) && process.env.WATCHTOWER_GATEWAY_ALLOW_REMOTE !== '1') {
    throw new Error('the local gateway binds to 127.0.0.1; for agents on other machines use the server\'s /gateway mount (it has auth), or set WATCHTOWER_GATEWAY_ALLOW_REMOTE=1 on a network you control');
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (o.token !== undefined && o.token !== '') headers.Authorization = `Bearer ${o.token}`;
  const app = createGateway({
    ...gatewayConfig(),
    brief: (i) => o.api.brief({ project: i.project, model: i.model, session_key: i.session_key, harness: i.harness, reason: 'startup' }),
    record: async (messages, request) => {
      await fetch(`${o.base}/api/gateway/events`, { method: 'POST', headers, body: JSON.stringify({ messages, request }), signal: AbortSignal.timeout(10_000) });
    },
    ...o.overrides,
  });
  return new Promise((resolve) => {
    const server = serve({ fetch: app.fetch, port: o.port, hostname: host }, (info: AddressInfo) => {
      resolve({ port: info.port, close: () => new Promise<void>((r) => server.close(() => r())) });
    });
  });
}
