import 'dotenv/config';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStructuredLogger, loadRuntimeConfig } from './core/config.ts';
import { isSupabaseServerConfigured } from './lib/supabase-admin.ts';
import {
  cleanupExpiredSecurityRecords,
  markWorkerStopped,
  processBackgroundJobsBatchAcrossTenants,
  processOutboxBatchAcrossTenants,
  upsertWorkerHeartbeat,
} from './core/outbox.ts';

const config = loadRuntimeConfig();
const logger = createStructuredLogger('forgecore-worker', config.LOG_LEVEL);
let running = true;

export async function runWorkerCycle(options?: {
  workerId?: string;
  workerMode?: 'cloud' | 'local';
  deviceId?: string | null;
  capabilities?: string[];
  leaseSeconds?: number;
  pollIntervalMs?: number;
}) {
  const runtime = loadRuntimeConfig();
  const workerId = options?.workerId ?? runtime.WORKER_ID;
  const workerMode = options?.workerMode ?? runtime.WORKER_MODE;
  const deviceId =
    options?.deviceId !== undefined
      ? options.deviceId
      : runtime.WORKER_DEVICE_ID
        ? runtime.WORKER_DEVICE_ID
        : null;
  const capabilities = options?.capabilities ?? runtime.workerCapabilities;
  const leaseSeconds = options?.leaseSeconds ?? runtime.WORKER_LEASE_SECONDS;
  const pollIntervalMs = options?.pollIntervalMs ?? runtime.WORKER_POLL_INTERVAL_MS;

  if (!isSupabaseServerConfigured()) {
    logger.debug('Worker idle: Supabase server credentials not configured.', { workerId, workerMode });
    return { outbox: { scanned: 0, completed: 0, failed: 0, skippedDuplicate: 0 }, jobs: { scanned: 0, completed: 0, failed: 0, reclaimed: 0 } };
  }

  const capabilityRecord = {
    outbox: true,
    jobs: true,
    skipLocked: true,
    workerMode,
    deviceId,
    list: capabilities,
  };

  await upsertWorkerHeartbeat({
    workerId,
    status: 'online',
    workerMode,
    deviceId,
    pollIntervalMs,
    leaseSeconds,
    capabilities: capabilityRecord,
  });

  await cleanupExpiredSecurityRecords().catch(() => undefined);

  const started = performance.now();
  const outboxResult =
    workerMode === 'local'
      ? { scanned: 0, completed: 0, failed: 0, skippedDuplicate: 0 }
      : await processOutboxBatchAcrossTenants({
          workerId,
          limit: 50,
          leaseSeconds,
        });

  const jobResult = running
    ? await processBackgroundJobsBatchAcrossTenants({
        workerId,
        limit: 20,
        leaseSeconds,
        workerMode,
        deviceId,
        capabilities,
      })
    : { scanned: 0, completed: 0, failed: 0, reclaimed: 0 };

  if (
    outboxResult.completed > 0 ||
    outboxResult.failed > 0 ||
    jobResult.completed > 0 ||
    jobResult.failed > 0
  ) {
    await upsertWorkerHeartbeat({
      workerId,
      status: 'online',
      workerMode,
      deviceId,
      pollIntervalMs,
      leaseSeconds,
      capabilities: capabilityRecord,
      outboxCompletedDelta: outboxResult.completed,
      outboxFailedDelta: outboxResult.failed,
      jobsCompletedDelta: jobResult.completed,
      jobsFailedDelta: jobResult.failed,
    });
  }

  if (outboxResult.scanned > 0 || jobResult.scanned > 0) {
    logger.info('Worker cycle processed queues', {
      workerId,
      workerMode,
      deviceId,
      durationMs: Number((performance.now() - started).toFixed(2)),
      outbox: outboxResult,
      jobs: jobResult,
    });
  }

  return { outbox: outboxResult, jobs: jobResult };
}

export async function startWorker() {
  logger.info('ForgeCore background worker starting', {
    workerId: config.WORKER_ID,
    workerMode: config.WORKER_MODE,
    deviceId: config.WORKER_DEVICE_ID || null,
    capabilities: config.workerCapabilities,
    pollIntervalMs: config.WORKER_POLL_INTERVAL_MS,
    leaseSeconds: config.WORKER_LEASE_SECONDS,
  });

  let sleepTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeSleep: (() => void) | null = null;

  const shutdown = (signal: string) => {
    logger.info('Worker received shutdown signal', { signal, workerId: config.WORKER_ID });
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
    try {
      await runWorkerCycle({
        workerId: config.WORKER_ID,
        workerMode: config.WORKER_MODE,
        deviceId: config.WORKER_DEVICE_ID || null,
        capabilities: config.workerCapabilities,
        leaseSeconds: config.WORKER_LEASE_SECONDS,
        pollIntervalMs: config.WORKER_POLL_INTERVAL_MS,
      });
    } catch (err) {
      logger.error('Worker cycle failed', {
        workerId: config.WORKER_ID,
        error: err instanceof Error ? err.message : 'unknown error',
      });
    }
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

  await markWorkerStopped(config.WORKER_ID, {
    workerMode: config.WORKER_MODE,
    deviceId: config.WORKER_DEVICE_ID || null,
  });
  logger.info('ForgeCore background worker stopped cleanly', { workerId: config.WORKER_ID });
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
