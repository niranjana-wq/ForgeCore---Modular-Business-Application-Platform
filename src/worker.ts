import 'dotenv/config';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStructuredLogger, loadRuntimeConfig } from './core/config.ts';
import { getSupabaseAdmin, isSupabaseServerConfigured } from './lib/supabase-admin.ts';
import {
  cleanupExpiredSecurityRecords,
  dispatchOutboxForOrganization,
  processBackgroundJobsForOrganization,
} from './core/outbox.ts';

const config = loadRuntimeConfig();
const logger = createStructuredLogger('forgecore-worker', config.LOG_LEVEL);
let running = true;

export async function runWorkerCycle() {
  if (!isSupabaseServerConfigured()) {
    logger.debug('Worker idle: Supabase server credentials not configured.');
    return;
  }

  await cleanupExpiredSecurityRecords().catch(() => undefined);

  const supabase = getSupabaseAdmin();

  const { data: outboxOrgs, error: outboxErr } = await supabase
    .from('outbox_events')
    .select('organization_id')
    .in('status', ['pending', 'failed', 'processing'])
    .limit(50);

  if (outboxErr) {
    logger.warn('Failed to poll outbox_events', {
      code: outboxErr.code,
      message: outboxErr.message,
    });
  }

  const { data: jobOrgs } = await supabase
    .from('background_jobs')
    .select('organization_id')
    .in('status', ['queued', 'failed', 'running'])
    .limit(50)
    .then((res) => res, () => ({ data: [] as { organization_id: number }[] }));

  const orgIds = Array.from(
    new Set([
      ...(outboxOrgs ?? []).map((o) => Number(o.organization_id)),
      ...(jobOrgs ?? []).map((o) => Number(o.organization_id)),
    ]),
  );

  for (const orgId of orgIds) {
    if (!running) break;
    const started = Date.now();
    try {
      const outboxResult = await dispatchOutboxForOrganization({
        organizationId: orgId,
        leaseSeconds: config.WORKER_LEASE_SECONDS,
      });
      const jobResult = await processBackgroundJobsForOrganization({
        organizationId: orgId,
        workerId: config.WORKER_ID,
        leaseSeconds: config.WORKER_LEASE_SECONDS,
      });

      if (outboxResult.scanned > 0 || jobResult.scanned > 0) {
        logger.info('Worker cycle processed tenant queue', {
          workerId: config.WORKER_ID,
          organizationId: orgId,
          durationMs: Date.now() - started,
          outbox: outboxResult,
          jobs: jobResult,
        });
      }
    } catch (err) {
      logger.error('Worker failed processing tenant queue', {
        workerId: config.WORKER_ID,
        organizationId: orgId,
        error: err instanceof Error ? err.message : 'unknown error',
      });
    }
  }
}

export async function startWorker() {
  logger.info('ForgeCore background worker starting', {
    workerId: config.WORKER_ID,
    pollIntervalMs: config.WORKER_POLL_INTERVAL_MS,
    leaseSeconds: config.WORKER_LEASE_SECONDS,
  });

  let sleepTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeSleep: (() => void) | null = null;

  const shutdown = (signal: string) => {
    logger.info('Worker received shutdown signal', { signal });
    running = false;
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
    }
    if (wakeSleep) {
      wakeSleep();
      wakeSleep = null;
    }
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  while (running) {
    await runWorkerCycle();
    if (!running) break;
    await new Promise<void>((resolve) => {
      wakeSleep = resolve;
      sleepTimer = setTimeout(() => {
        wakeSleep = null;
        sleepTimer = null;
        resolve();
      }, config.WORKER_POLL_INTERVAL_MS);
    });
  }

  logger.info('ForgeCore background worker stopped cleanly');
}

const isMainModule =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  startWorker().catch((err) => {
    logger.error('Fatal worker error', {
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  });
}
