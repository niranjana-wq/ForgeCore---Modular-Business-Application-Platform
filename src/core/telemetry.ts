import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import { getSupabaseAdmin, isSupabaseServerConfigured } from '../lib/supabase-admin.ts';
import { loadRuntimeConfig } from './config.ts';

export interface ActiveTraceContext {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  traceparent: string;
  correlationId: string;
}

export interface RecordedSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  durationMs: number;
  status: 'ok' | 'error';
  attributes: Record<string, string | number | boolean>;
}

export type DurationMetricKey = 'api_request' | 'worker_outbox' | 'worker_job' | 'db_claim';

interface DurationAccumulator {
  count: number;
  sumMs: number;
  maxMs: number;
  samples: number[];
}

const MAX_RECENT_SPANS = 200;
const MAX_DURATION_SAMPLES = 500;
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

const traceStorage = new AsyncLocalStorage<ActiveTraceContext>();
const recentSpans: RecordedSpan[] = [];
const durations: Record<DurationMetricKey, DurationAccumulator> = {
  api_request: { count: 0, sumMs: 0, maxMs: 0, samples: [] },
  worker_outbox: { count: 0, sumMs: 0, maxMs: 0, samples: [] },
  worker_job: { count: 0, sumMs: 0, maxMs: 0, samples: [] },
  db_claim: { count: 0, sumMs: 0, maxMs: 0, samples: [] },
};

const counters = {
  outboxProcessedTotal: 0,
  outboxFailedTotal: 0,
  jobsProcessedTotal: 0,
  jobsFailedTotal: 0,
  jobsReclaimedTotal: 0,
};

export function randomTraceId(): string {
  return crypto.randomBytes(16).toString('hex');
}

export function randomSpanId(): string {
  return crypto.randomBytes(8).toString('hex');
}

export function formatTraceparent(traceId: string, spanId: string, sampled = true): string {
  return `00-${traceId.toLowerCase()}-${spanId.toLowerCase()}-${sampled ? '01' : '00'}`;
}

export function parseTraceparent(header: unknown): { traceId: string; spanId: string; flags: string } | null {
  if (typeof header !== 'string') return null;
  const match = TRACEPARENT_RE.exec(header.trim());
  if (!match) return null;
  const [, traceId, spanId, flags] = match;
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return null;
  return {
    traceId: traceId.toLowerCase(),
    spanId: spanId.toLowerCase(),
    flags: flags.toLowerCase(),
  };
}

export function createTraceContext(
  incomingTraceparent: unknown,
  correlationId: string,
): ActiveTraceContext {
  const parsed = parseTraceparent(incomingTraceparent);
  const traceId = parsed ? parsed.traceId : randomTraceId();
  const parentSpanId = parsed ? parsed.spanId : null;
  const spanId = randomSpanId();
  return {
    traceId,
    spanId,
    parentSpanId,
    traceparent: formatTraceparent(traceId, spanId, true),
    correlationId,
  };
}

export function getActiveTraceContext(): ActiveTraceContext | undefined {
  return traceStorage.getStore();
}

export function runWithTraceContext<T>(ctx: ActiveTraceContext, fn: () => T): T {
  return traceStorage.run(ctx, fn);
}

export function recordDurationMetric(key: DurationMetricKey, durationMs: number): void {
  const safeMs = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  const acc = durations[key];
  acc.count += 1;
  acc.sumMs += safeMs;
  if (safeMs > acc.maxMs) acc.maxMs = safeMs;
  acc.samples.push(safeMs);
  if (acc.samples.length > MAX_DURATION_SAMPLES) {
    acc.samples.shift();
  }
}

export function incrementTelemetryCounter(
  name: keyof typeof counters,
  delta = 1,
): void {
  if (delta > 0) {
    counters[name] += delta;
  }
}

export function computeDurationSummary(key: DurationMetricKey) {
  const acc = durations[key];
  const avgMs = acc.count > 0 ? Number((acc.sumMs / acc.count).toFixed(2)) : 0;
  let p95Ms = 0;
  if (acc.samples.length > 0) {
    const sorted = [...acc.samples].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    p95Ms = Number(sorted[idx].toFixed(2));
  }
  return {
    count: acc.count,
    avgMs,
    p95Ms,
    maxMs: Number(acc.maxMs.toFixed(2)),
  };
}

function maybeExportOtlpSpan(span: RecordedSpan): void {
  const cfg = loadRuntimeConfig();
  const endpoint = cfg.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT.trim();
  if (!endpoint) return;

  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: cfg.OTEL_SERVICE_NAME || 'forgecore-platform' } },
            { key: 'deployment.environment', value: { stringValue: cfg.NODE_ENV } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: 'forgecore.telemetry', version: '1.0.0' },
            spans: [
              {
                traceId: span.traceId,
                spanId: span.spanId,
                ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
                name: span.name,
                kind: 1,
                startTimeUnixNano: span.startTimeUnixNano,
                endTimeUnixNano: span.endTimeUnixNano,
                attributes: Object.entries(span.attributes).map(([key, val]) => ({
                  key,
                  value:
                    typeof val === 'number'
                      ? { doubleValue: val }
                      : typeof val === 'boolean'
                        ? { boolValue: val }
                        : { stringValue: String(val) },
                })),
                status: { code: span.status === 'ok' ? 1 : 2 },
              },
            ],
          },
        ],
      },
    ],
  };

  void fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(1500),
  }).catch(() => undefined);
}

export async function runWithSpan<T>(
  name: string,
  options: {
    parentTraceparent?: string | null;
    correlationId?: string;
    attributes?: Record<string, string | number | boolean>;
  },
  fn: (ctx: ActiveTraceContext) => Promise<T>,
): Promise<T> {
  const active = getActiveTraceContext();
  const correlationId = options.correlationId || active?.correlationId || crypto.randomUUID();
  const ctx =
    options.parentTraceparent || !active
      ? createTraceContext(options.parentTraceparent ?? null, correlationId)
      : {
          traceId: active.traceId,
          spanId: randomSpanId(),
          parentSpanId: active.spanId,
          traceparent: formatTraceparent(active.traceId, randomSpanId(), true),
          correlationId,
        };

  // Keep traceparent synchronized with ctx.spanId
  ctx.traceparent = formatTraceparent(ctx.traceId, ctx.spanId, true);

  const startWallMs = Date.now();
  const startPerf = performance.now();
  let status: 'ok' | 'error' = 'ok';
  try {
    return await traceStorage.run(ctx, () => fn(ctx));
  } catch (err) {
    status = 'error';
    throw err;
  } finally {
    const durationMs = Number((performance.now() - startPerf).toFixed(3));
    const endWallMs = startWallMs + Math.round(durationMs);
    const span: RecordedSpan = {
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      parentSpanId: ctx.parentSpanId,
      name,
      startTimeUnixNano: (BigInt(startWallMs) * 1_000_000n).toString(),
      endTimeUnixNano: (BigInt(endWallMs) * 1_000_000n).toString(),
      durationMs,
      status,
      attributes: {
        'forgecore.correlation_id': ctx.correlationId,
        ...(options.attributes ?? {}),
      },
    };
    recentSpans.push(span);
    if (recentSpans.length > MAX_RECENT_SPANS) {
      recentSpans.shift();
    }
    maybeExportOtlpSpan(span);
  }
}

export function recordTelemetrySpan(input: {
  traceId: string;
  parentSpanId?: string | null;
  name: string;
  kind?: string;
  status: 'ok' | 'error';
  startTimeMs: number;
  durationMs: number;
  attributes?: Record<string, string | number | boolean>;
}): void {
  const active = getActiveTraceContext();
  const span: RecordedSpan = {
    traceId: input.traceId,
    spanId: randomSpanId(),
    parentSpanId: input.parentSpanId ?? active?.spanId ?? null,
    name: input.name,
    startTimeUnixNano: (BigInt(Math.max(0, Math.round(input.startTimeMs))) * 1_000_000n).toString(),
    endTimeUnixNano: (
      BigInt(Math.max(0, Math.round(input.startTimeMs + Math.max(0, input.durationMs)))) * 1_000_000n
    ).toString(),
    durationMs: input.durationMs,
    status: input.status,
    attributes: {
      ...(input.kind ? { 'span.kind': input.kind } : {}),
      ...(active ? { 'forgecore.correlation_id': active.correlationId } : {}),
      ...(input.attributes ?? {}),
    },
  };
  recentSpans.push(span);
  if (recentSpans.length > MAX_RECENT_SPANS) {
    recentSpans.shift();
  }
  maybeExportOtlpSpan(span);
}

export function getRecentSpans(): RecordedSpan[] {
  return [...recentSpans];
}

export function getTelemetryCounters() {
  return { ...counters };
}

export function resetTelemetryForTest(): void {
  recentSpans.length = 0;
  for (const key of Object.keys(durations) as DurationMetricKey[]) {
    durations[key] = { count: 0, sumMs: 0, maxMs: 0, samples: [] };
  }
  counters.outboxProcessedTotal = 0;
  counters.outboxFailedTotal = 0;
  counters.jobsProcessedTotal = 0;
  counters.jobsFailedTotal = 0;
  counters.jobsReclaimedTotal = 0;
}

export interface OperationalMetricsSnapshot {
  queueDepth: {
    outboxPending: number;
    outboxFailed: number;
    outboxProcessing: number;
    outboxDeadLetter: number;
    jobsQueued: number;
    jobsFailed: number;
    jobsRunning: number;
    jobsDeadLetter: number;
  };
  oldestPendingAgeSeconds: {
    outbox: number;
    jobs: number;
  };
  workers: {
    onlineCount: number;
    staleCount: number;
    totalRegistered: number;
    staleThresholdSeconds: number;
    nodes: {
      workerId: string;
      hostname: string;
      pid: number;
      status: string;
      workerMode: string;
      deviceId: string | null;
      capabilities: Record<string, unknown>;
      stale: boolean;
      lastHeartbeatAt: string;
      jobsCompleted: number;
      jobsFailed: number;
      outboxCompleted: number;
      outboxFailed: number;
    }[];
  };
}

export async function collectOperationalMetrics(): Promise<OperationalMetricsSnapshot> {
  const cfg = loadRuntimeConfig();
  const staleThresholdSeconds = cfg.WORKER_STALE_AFTER_SECONDS;
  const empty: OperationalMetricsSnapshot = {
    queueDepth: {
      outboxPending: 0,
      outboxFailed: 0,
      outboxProcessing: 0,
      outboxDeadLetter: 0,
      jobsQueued: 0,
      jobsFailed: 0,
      jobsRunning: 0,
      jobsDeadLetter: 0,
    },
    oldestPendingAgeSeconds: {
      outbox: 0,
      jobs: 0,
    },
    workers: {
      onlineCount: 0,
      staleCount: 0,
      totalRegistered: 0,
      staleThresholdSeconds,
      nodes: [],
    },
  };

  if (!isSupabaseServerConfigured()) {
    return empty;
  }

  const supabase = getSupabaseAdmin();
  const nowMs = Date.now();

  try {
    const { data: outboxRows } = await supabase
      .from('outbox_events')
      .select('status, created_at')
      .in('status', ['pending', 'failed', 'processing', 'dead_letter'])
      .limit(2000);

    let oldestOutboxMs: number | null = null;
    for (const row of outboxRows ?? []) {
      const status = String(row.status);
      if (status === 'pending') empty.queueDepth.outboxPending += 1;
      else if (status === 'failed') empty.queueDepth.outboxFailed += 1;
      else if (status === 'processing') empty.queueDepth.outboxProcessing += 1;
      else if (status === 'dead_letter') empty.queueDepth.outboxDeadLetter += 1;

      if (status === 'pending' || status === 'failed') {
        const ts = Date.parse(String(row.created_at ?? ''));
        if (!Number.isNaN(ts) && (oldestOutboxMs === null || ts < oldestOutboxMs)) {
          oldestOutboxMs = ts;
        }
      }
    }
    if (oldestOutboxMs !== null) {
      empty.oldestPendingAgeSeconds.outbox = Math.max(0, Math.floor((nowMs - oldestOutboxMs) / 1000));
    }
  } catch {
    // Non-fatal in metrics collection
  }

  try {
    const { data: jobRows } = await supabase
      .from('background_jobs')
      .select('status, created_at, scheduled_at')
      .in('status', ['queued', 'failed', 'running', 'dead_letter'])
      .limit(2000);

    let oldestJobMs: number | null = null;
    for (const row of jobRows ?? []) {
      const status = String(row.status);
      if (status === 'queued') empty.queueDepth.jobsQueued += 1;
      else if (status === 'failed') empty.queueDepth.jobsFailed += 1;
      else if (status === 'running') empty.queueDepth.jobsRunning += 1;
      else if (status === 'dead_letter') empty.queueDepth.jobsDeadLetter += 1;

      if (status === 'queued' || status === 'failed') {
        const ts = Date.parse(String(row.scheduled_at ?? row.created_at ?? ''));
        if (!Number.isNaN(ts) && ts <= nowMs && (oldestJobMs === null || ts < oldestJobMs)) {
          oldestJobMs = ts;
        }
      }
    }
    if (oldestJobMs !== null) {
      empty.oldestPendingAgeSeconds.jobs = Math.max(0, Math.floor((nowMs - oldestJobMs) / 1000));
    }
  } catch {
    // Non-fatal in metrics collection
  }

  try {
    const { data: workerRows } = await supabase
      .from('worker_nodes')
      .select('*')
      .order('last_heartbeat_at', { ascending: false })
      .limit(100);

    for (const w of workerRows ?? []) {
      const status = String(w.status ?? 'online');
      const hbIso = String(w.last_heartbeat_at ?? w.updated_at ?? '');
      const hbMs = Date.parse(hbIso);
      const ageSec = Number.isNaN(hbMs) ? staleThresholdSeconds + 1 : (nowMs - hbMs) / 1000;
      const stale = status !== 'stopped' && ageSec > staleThresholdSeconds;

      empty.workers.totalRegistered += 1;
      if (status === 'online' && !stale) {
        empty.workers.onlineCount += 1;
      } else if (stale) {
        empty.workers.staleCount += 1;
      }

      empty.workers.nodes.push({
        workerId: String(w.worker_id),
        hostname: String(w.hostname ?? ''),
        pid: Number(w.pid ?? 0),
        status,
        workerMode: String(w.worker_mode ?? 'cloud'),
        deviceId: w.device_id ? String(w.device_id) : null,
        capabilities:
          w.capabilities_json && typeof w.capabilities_json === 'object'
            ? (w.capabilities_json as Record<string, unknown>)
            : {},
        stale,
        lastHeartbeatAt: hbIso,
        jobsCompleted: Number(w.jobs_completed ?? 0),
        jobsFailed: Number(w.jobs_failed ?? 0),
        outboxCompleted: Number(w.outbox_completed ?? 0),
        outboxFailed: Number(w.outbox_failed ?? 0),
      });
    }
  } catch {
    // worker_nodes migration not yet applied
  }

  return empty;
}
