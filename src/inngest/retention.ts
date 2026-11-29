/**
 * Watchtower: Retention (optional)
 *
 * WATCHTOWER_RETENTION_DAYS=90 forgets sessions older than 90 days, daily:
 * the transcript, its turns, and lessons nothing newer backs. Unset (the
 * default) keeps everything.
 */

import type { Inngest } from 'inngest';
import { rpcWatchtower } from '../lib/db.js';
import { logger } from '../lib/logger.js';

export function retentionDays(e: NodeJS.ProcessEnv = process.env): number | null {
  const n = Number(e.WATCHTOWER_RETENTION_DAYS);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

export function createRetention(client: Inngest) {
  return client.createFunction(
    { id: 'watchtower/retention', name: 'Watchtower: Retention', triggers: [{ cron: '17 3 * * *' }], retries: 1 },
    async ({ step }) => {
      const days = retentionDays();
      if (days === null) return { status: 'skip', reason: 'WATCHTOWER_RETENTION_DAYS not set' };
      const pruned = await step.run('prune', async () => {
        const { data, error } = await rpcWatchtower('prune_sessions', { p_days: days });
        if (error !== null) throw new Error(`prune_sessions failed: ${error.message}`);
        return typeof data === 'number' ? data : 0;
      });
      logger.info({ days, pruned }, '[Watchtower/Retention] Pruned sessions');
      return { status: 'complete', days, pruned };
    },
  );
}
