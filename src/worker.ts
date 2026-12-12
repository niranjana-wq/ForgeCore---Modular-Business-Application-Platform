import 'dotenv/config';
import { createStructuredLogger, loadConfig } from '../packages/config/src/index.ts';
import { isSupabaseServerConfigured, getSupabaseAdmin } from './lib/supabase-admin.ts';
import { dispatchOutboxForOrganization } from './core/outbox.ts';

const config = loadConfig();
const logger = createStructuredLogger('forgecore-worker', config.LOG_LEVEL);

let running = true;

async function runWorkerCycle() {
  if (!isSupabaseServerConfigured()) {
    logger.debug('Worker idle: Supabase server credentials not configured.');
    return;
  }

  const supabase = getSupabaseAdmin();
  const { data: orgs, error } = await supabase
    .from('outbox_events')
    .select('organization_id')
    .in('status', ['pending', 'failed'])
    .limit(50);

  if (error) {
    logger.warn('Failed to poll outbox_events', { code: error.code, message: error.message });
    return;
  }

  const orgIds = Array.from(new Set((orgs ?? []).map((o) => Number(o.organization_id))));
  for (const orgId of orgIds) {
    if (!running) break;
    const started = Date.now();
    try {
      const result = await dispatchOutboxForOrganization({ organizationId: orgId });
      logger.info('Worker processed tenant outbox', {
        workerId: config.WORKER_ID,
        organizationId: orgId,
        durationMs: Date.now() - started,
        ...result,
      });
    } catch (err) {
      logger.error('Worker failed processing tenant outbox', {
        workerId: config.WORKER_ID,
        organizationId: orgId,
        error: err instanceof Error ? err.message : 'unknown error',
      });
    }
  }
}

async function startWorker() {
  logger.info('ForgeCore background worker starting', {
    workerId: config.WORKER_ID,
    pollIntervalMs: config.WORKER_POLL_INTERVAL_MS,
    leaseSeconds: config.WORKER_LEASE_SECONDS,
  });

  const shutdown = (signal: string) => {
    logger.info('Worker received shutdown signal', { signal });
    running = false;
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  while (running) {
    await runWorkerCycle();
    await new Promise((resolve) => setTimeout(resolve, config.WORKER_POLL_INTERVAL_MS));
  }

  logger.info('ForgeCore background worker stopped cleanly');
}

startWorker().catch((err) => {
  logger.error('Fatal worker error', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
