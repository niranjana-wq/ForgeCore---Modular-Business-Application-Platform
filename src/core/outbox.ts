import crypto from 'node:crypto';
import os from 'node:os';
import { getSupabaseAdmin, isSupabaseServerConfigured } from '../lib/supabase-admin.ts';
import { loadRuntimeConfig } from './config.ts';
import {
  assertPublicWebhookTarget,
  decryptCredential,
  signWebhookPayload,
} from './security.ts';
import {
  getActiveTraceContext,
  incrementTelemetryCounter,
  recordDurationMetric,
  runWithSpan,
} from './telemetry.ts';

function computeBackoffMs(attempt: number): number {
  const base = Math.min(60_000, 1000 * 2 ** Math.max(0, attempt - 1));
  return base;
}

function resolveAdapterSigningSecret(adapter: Record<string, unknown>): string | undefined {
  const encrypted = adapter.credentials_encrypted;
  if (typeof encrypted !== 'string' || !encrypted.trim()) return undefined;
  try {
    const parsed = JSON.parse(decryptCredential(encrypted)) as { webhookSecret?: string };
    return typeof parsed.webhookSecret === 'string' && parsed.webhookSecret.trim()
      ? parsed.webhookSecret.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

function resolveRowTrace(row: Record<string, unknown>): {
  traceId: string | null;
  traceparent: string | null;
} {
  const payload =
    row.payload_json && typeof row.payload_json === 'object'
      ? (row.payload_json as Record<string, unknown>)
      : null;
  const nested =
    payload?._trace && typeof payload._trace === 'object'
      ? (payload._trace as Record<string, unknown>)
      : null;

  const traceparent =
    typeof row.traceparent === 'string' && row.traceparent.trim()
      ? row.traceparent.trim()
      : typeof nested?.traceparent === 'string' && nested.traceparent.trim()
        ? nested.traceparent.trim()
        : null;
  const traceId =
    typeof row.trace_id === 'string' && row.trace_id.trim()
      ? row.trace_id.trim()
      : typeof nested?.traceId === 'string' && nested.traceId.trim()
        ? nested.traceId.trim()
        : null;

  return { traceId, traceparent };
}

function isMissingRpcError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  return err.code === '42883' || /does not exist|Could not find the function/i.test(err.message ?? '');
}

export async function upsertWorkerHeartbeat(params: {
  workerId: string;
  status?: 'online' | 'draining' | 'stopped';
  workerMode?: 'cloud' | 'local';
  deviceId?: string | null;
  pollIntervalMs?: number;
  leaseSeconds?: number;
  capabilities?: Record<string, unknown>;
  jobsCompletedDelta?: number;
  jobsFailedDelta?: number;
  outboxCompletedDelta?: number;
  outboxFailedDelta?: number;
}): Promise<void> {
  if (!isSupabaseServerConfigured()) return;
  const supabase = getSupabaseAdmin();
  const cfg = loadRuntimeConfig();
  const hostname = os.hostname();
  const pid = process.pid;
  const status = params.status ?? 'online';
  const workerMode = params.workerMode ?? cfg.WORKER_MODE;
  const deviceId = params.deviceId !== undefined ? params.deviceId : cfg.WORKER_DEVICE_ID || null;
  const pollIntervalMs = params.pollIntervalMs ?? 5000;
  const leaseSeconds = params.leaseSeconds ?? 30;
  const capabilities = params.capabilities ?? {
    outbox: true,
    jobs: true,
    list: cfg.workerCapabilities,
  };

  try {
    const { error } = await supabase.rpc('tx_upsert_worker_heartbeat', {
      p_worker_id: params.workerId,
      p_hostname: hostname,
      p_pid: pid,
      p_status: status,
      p_poll_interval_ms: pollIntervalMs,
      p_lease_seconds: leaseSeconds,
      p_capabilities_json: capabilities,
      p_jobs_completed_delta: params.jobsCompletedDelta ?? 0,
      p_jobs_failed_delta: params.jobsFailedDelta ?? 0,
      p_outbox_completed_delta: params.outboxCompletedDelta ?? 0,
      p_outbox_failed_delta: params.outboxFailedDelta ?? 0,
      p_worker_mode: workerMode,
      p_device_id: deviceId,
    });

    if (error && isMissingRpcError(error)) {
      const nowIso = new Date().toISOString();
      await supabase
        .from('worker_nodes')
        .upsert(
          {
            worker_id: params.workerId,
            hostname,
            pid,
            status,
            worker_mode: workerMode,
            device_id: deviceId,
            capabilities_json: capabilities,
            poll_interval_ms: pollIntervalMs,
            lease_seconds: leaseSeconds,
            last_heartbeat_at: nowIso,
            updated_at: nowIso,
          },
          { onConflict: 'worker_id' },
        )
        .then(() => undefined, () => undefined);
    }
  } catch {
    // Heartbeat updates remain best-effort if worker_nodes table is not yet migrated
  }
}

export async function markWorkerStopped(
  workerId: string,
  options?: { workerMode?: 'cloud' | 'local'; deviceId?: string | null },
): Promise<void> {
  await upsertWorkerHeartbeat({
    workerId,
    status: 'stopped',
    workerMode: options?.workerMode,
    deviceId: options?.deviceId,
  });
}

export async function enqueueOutboxEvent(params: {
  organizationId: number;
  eventType: string;
  correlationId: string;
  payload: Record<string, unknown>;
}) {
  const supabase = getSupabaseAdmin();
  const trace = getActiveTraceContext();
  const eventId = crypto.randomUUID();
  const { data, error } = await supabase
    .from('outbox_events')
    .insert({
      event_id: eventId,
      organization_id: params.organizationId,
      event_type: params.eventType,
      version: '1.0',
      correlation_id: params.correlationId,
      trace_id: trace?.traceId ?? null,
      traceparent: trace?.traceparent ?? null,
      payload_json: params.payload,
      status: 'pending',
      attempts: 0,
    })
    .select()
    .single();

  if (error) throw new Error('Failed to enqueue outbox event.');
  return data;
}

async function deliverWebhookEvent(params: {
  endpoint: string;
  eventId: string;
  eventType: string;
  correlationId: string;
  traceparent?: string | null;
  organizationId: number;
  payload: Record<string, unknown>;
  signingSecret?: string;
}): Promise<{ ok: boolean; detail: string }> {
  try {
    await assertPublicWebhookTarget(params.endpoint);
    const body = JSON.stringify({
      eventId: params.eventId,
      eventType: params.eventType,
      organizationId: params.organizationId,
      correlationId: params.correlationId,
      timestamp: new Date().toISOString(),
      payload: params.payload,
    });
    const signature = signWebhookPayload(body, params.signingSecret);
    const activeTrace = getActiveTraceContext();
    const traceparentHeader = params.traceparent || activeTrace?.traceparent;

    const res = await fetch(params.endpoint, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(4000),
      headers: {
        'Content-Type': 'application/json',
        'X-ForgeCore-Event': params.eventType,
        'X-ForgeCore-Event-Id': params.eventId,
        'X-ForgeCore-Correlation-Id': params.correlationId,
        'X-ForgeCore-Signature': signature,
        ...(traceparentHeader ? { traceparent: traceparentHeader } : {}),
      },
      body,
    });

    if (res.ok) {
      return { ok: true, detail: `HTTP ${res.status} delivered.` };
    }
    return { ok: false, detail: `HTTP ${res.status} ${res.statusText}`.trim() };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Webhook request failed.';
    return { ok: false, detail: msg.slice(0, 180) };
  }
}

export async function testIntegrationAdapter(params: {
  organizationId: number;
  integrationId: number;
  correlationId: string;
}) {
  const supabase = getSupabaseAdmin();
  const trace = getActiveTraceContext();
  const { data: adapter, error } = await supabase
    .from('integration_records')
    .select('*')
    .eq('id', params.integrationId)
    .eq('organization_id', params.organizationId)
    .maybeSingle();

  if (error || !adapter) {
    return null;
  }

  const endpoint = String(adapter.endpoint);
  const nextAttempts = Number(adapter.attempts ?? 0) + 1;

  if (endpoint.startsWith('event://') || endpoint.includes('.example.internal')) {
    const { data: updated } = await supabase
      .from('integration_records')
      .update({
        status: 'succeeded',
        attempts: nextAttempts,
        last_outcome: 'Internal reference adapter verified (non-routable placeholder).',
        correlation_id: params.correlationId,
      })
      .eq('id', adapter.id)
      .eq('organization_id', params.organizationId)
      .select()
      .single();
    return updated;
  }

  const delivery = await deliverWebhookEvent({
    endpoint,
    eventId: crypto.randomUUID(),
    eventType: 'integration.ping',
    correlationId: params.correlationId,
    traceparent: trace?.traceparent ?? null,
    organizationId: params.organizationId,
    payload: { adapterKey: adapter.adapter_key, ping: true },
    signingSecret: resolveAdapterSigningSecret(adapter as Record<string, unknown>),
  });

  const { data: updated } = await supabase
    .from('integration_records')
    .update({
      status: delivery.ok ? 'succeeded' : 'failed',
      attempts: nextAttempts,
      last_outcome: delivery.detail,
      correlation_id: params.correlationId,
    })
    .eq('id', adapter.id)
    .eq('organization_id', params.organizationId)
    .select()
    .single();

  return updated;
}

async function claimOutboxEventsAtomically(params: {
  workerId: string;
  limit: number;
  leaseSeconds: number;
  organizationId: number | null;
}): Promise<Record<string, unknown>[]> {
  const supabase = getSupabaseAdmin();
  const started = performance.now();

  const { data: rpcRows, error: rpcErr } = await supabase.rpc('tx_claim_outbox_events', {
    p_worker_id: params.workerId,
    p_limit: params.limit,
    p_lease_seconds: params.leaseSeconds,
    p_organization_id: params.organizationId,
  });

  if (!rpcErr && Array.isArray(rpcRows)) {
    recordDurationMetric('db_claim', performance.now() - started);
    return rpcRows as Record<string, unknown>[];
  }

  if (rpcErr && !isMissingRpcError(rpcErr)) {
    throw new Error('Failed to atomically claim pending outbox events.');
  }

  // Rolling-upgrade CAS fallback if migration 012 RPC is not yet present
  let query = supabase
    .from('outbox_events')
    .select('*')
    .in('status', ['pending', 'failed', 'processing'])
    .order('id', { ascending: true })
    .limit(params.limit);

  if (params.organizationId !== null) {
    query = query.eq('organization_id', params.organizationId);
  }

  const { data: candidates, error } = await query;
  if (error) throw new Error('Failed to query pending outbox events.');

  const nowMs = Date.now();
  const leaseMs = params.leaseSeconds * 1000;
  const due = (candidates ?? []).filter((evt) => {
    if (evt.status === 'processing') {
      if (!evt.next_attempt_at) return false;
      const leaseExpMs = Date.parse(String(evt.next_attempt_at));
      return !Number.isNaN(leaseExpMs) && leaseExpMs <= nowMs;
    }
    if (!evt.next_attempt_at) return true;
    const nextMs = Date.parse(String(evt.next_attempt_at));
    return Number.isNaN(nextMs) || nextMs <= nowMs;
  });

  const claimedList: Record<string, unknown>[] = [];
  for (const evt of due) {
    const leaseExpiresIso = new Date(Date.now() + leaseMs).toISOString();
    const claimPayload: Record<string, unknown> = { status: 'processing' };
    if ('next_attempt_at' in evt) {
      claimPayload.next_attempt_at = leaseExpiresIso;
    }
    let claimQuery = supabase
      .from('outbox_events')
      .update(claimPayload)
      .eq('id', evt.id)
      .eq('organization_id', evt.organization_id)
      .eq('status', String(evt.status));
    if (evt.status === 'processing' && evt.next_attempt_at) {
      claimQuery = claimQuery.eq('next_attempt_at', String(evt.next_attempt_at));
    }
    const { data: claimed } = await claimQuery.select().maybeSingle();
    if (claimed) claimedList.push(claimed as Record<string, unknown>);
  }
  recordDurationMetric('db_claim', performance.now() - started);
  return claimedList;
}

async function processClaimedOutboxEvent(
  claimed: Record<string, unknown>,
  options: { simulateFailure?: boolean; adaptersByOrg: Map<number, Record<string, unknown>[]> },
): Promise<'completed' | 'failed' | 'skippedDuplicate'> {
  const supabase = getSupabaseAdmin();
  const orgId = Number(claimed.organization_id);
  const correlationId = String(claimed.correlation_id ?? crypto.randomUUID());
  const rowTrace = resolveRowTrace(claimed);
  const started = performance.now();

  return runWithSpan(
    'worker.outbox.dispatch',
    {
      parentTraceparent: rowTrace.traceparent,
      correlationId,
      attributes: {
        'forgecore.organization_id': orgId,
        'forgecore.event_id': String(claimed.event_id),
        'forgecore.event_type': String(claimed.event_type),
      },
    },
    async (spanCtx) => {
      try {
        const nextAttempts = Number(claimed.attempts) + 1;
        const maxAttempts = Number(claimed.max_attempts ?? 5);

        if (options.simulateFailure) {
          const deadLetter = nextAttempts >= maxAttempts;
          const updatePayload: Record<string, unknown> = {
            status: deadLetter ? 'dead_letter' : 'failed',
            attempts: nextAttempts,
            last_error: 'Simulated downstream integration timeout (bounded backoff ready).',
          };
          if ('next_attempt_at' in claimed) {
            updatePayload.next_attempt_at = new Date(
              Date.now() + computeBackoffMs(nextAttempts),
            ).toISOString();
          }
          const { error: failErr } = await supabase
            .from('outbox_events')
            .update(updatePayload)
            .eq('id', claimed.id)
            .eq('organization_id', orgId);
          if (failErr && deadLetter) {
            await supabase
              .from('outbox_events')
              .update({
                status: 'failed',
                attempts: nextAttempts,
                last_error: 'Simulated downstream integration timeout (bounded backoff ready).',
              })
              .eq('id', claimed.id)
              .eq('organization_id', orgId);
          }
          incrementTelemetryCounter('outboxFailedTotal');
          return 'failed';
        }

        const { data: alreadyProcessed } = await supabase
          .from('processed_events')
          .select('id')
          .eq('consumer_name', 'outbox.dispatcher')
          .eq('event_id', String(claimed.event_id))
          .maybeSingle()
          .then((r) => r, () => ({ data: null }));

        if (alreadyProcessed) {
          await supabase
            .from('outbox_events')
            .update({
              status: 'completed',
              last_error: null,
              next_attempt_at: new Date().toISOString(),
              processed_at: new Date().toISOString(),
            })
            .eq('id', claimed.id)
            .eq('organization_id', orgId);
          incrementTelemetryCounter('outboxProcessedTotal');
          return 'skippedDuplicate';
        }

        let externalAdapters = options.adaptersByOrg.get(orgId);
        if (!externalAdapters) {
          const { data: adapters } = await supabase
            .from('integration_records')
            .select('*')
            .eq('organization_id', orgId)
            .neq('adapter_key', 'outbox.dispatcher');

          externalAdapters = (adapters ?? []).filter((a) => {
            const ep = String(a.endpoint ?? '');
            return (
              (ep.startsWith('https://') || ep.startsWith('http://')) &&
              !ep.includes('.example.internal')
            );
          }) as Record<string, unknown>[];
          options.adaptersByOrg.set(orgId, externalAdapters);
        }

        let deliveryFailures = 0;
        const failureNotes: string[] = [];

        for (const adapter of externalAdapters) {
          const outcome = await deliverWebhookEvent({
            endpoint: String(adapter.endpoint),
            eventId: String(claimed.event_id),
            eventType: String(claimed.event_type),
            correlationId,
            traceparent: spanCtx.traceparent,
            organizationId: orgId,
            payload: (claimed.payload_json ?? {}) as Record<string, unknown>,
            signingSecret: resolveAdapterSigningSecret(adapter),
          });

          const nextAdapterAttempts = Number(adapter.attempts ?? 0) + 1;
          adapter.attempts = nextAdapterAttempts;
          await supabase
            .from('integration_records')
            .update({
              status: outcome.ok ? 'succeeded' : 'failed',
              attempts: nextAdapterAttempts,
              last_outcome: `${claimed.event_type}: ${outcome.detail}`,
              correlation_id: correlationId,
            })
            .eq('id', adapter.id)
            .eq('organization_id', orgId);

          if (!outcome.ok) {
            deliveryFailures += 1;
            failureNotes.push(`${adapter.adapter_key}: ${outcome.detail}`);
          }
        }

        if (deliveryFailures > 0) {
          const deadLetter = nextAttempts >= maxAttempts;
          const failUpdate: Record<string, unknown> = {
            status: deadLetter ? 'dead_letter' : 'failed',
            attempts: nextAttempts,
            last_error: failureNotes.join('; ').slice(0, 240),
          };
          if ('next_attempt_at' in claimed) {
            failUpdate.next_attempt_at = new Date(
              Date.now() + computeBackoffMs(nextAttempts),
            ).toISOString();
          }
          const { error: updErr } = await supabase
            .from('outbox_events')
            .update(failUpdate)
            .eq('id', claimed.id)
            .eq('organization_id', orgId);
          if (updErr && deadLetter) {
            await supabase
              .from('outbox_events')
              .update({
                status: 'failed',
                attempts: nextAttempts,
                last_error: failureNotes.join('; ').slice(0, 240),
              })
              .eq('id', claimed.id)
              .eq('organization_id', orgId);
          }
          incrementTelemetryCounter('outboxFailedTotal');
          return 'failed';
        }

        await supabase
          .from('processed_events')
          .upsert(
            {
              organization_id: orgId,
              consumer_name: 'outbox.dispatcher',
              event_id: String(claimed.event_id),
            },
            { onConflict: 'consumer_name,event_id' },
          )
          .then(() => undefined, () => undefined);

        await supabase
          .from('outbox_events')
          .update({
            status: 'completed',
            attempts: nextAttempts,
            last_error: null,
            next_attempt_at: new Date().toISOString(),
            processed_at: new Date().toISOString(),
          })
          .eq('id', claimed.id)
          .eq('organization_id', orgId);

        await supabase.from('integration_records').insert({
          organization_id: orgId,
          adapter_key: 'outbox.dispatcher',
          endpoint: `event://${claimed.event_type}`,
          status: 'succeeded',
          attempts: nextAttempts,
          last_outcome:
            externalAdapters.length > 0
              ? `Delivered ${claimed.event_id} to ${externalAdapters.length} webhook(s).`
              : `Dispatched ${claimed.event_id} cleanly.`,
          correlation_id: correlationId,
        });

        if (claimed.event_type === 'record.created' || claimed.event_type === 'member.invited') {
          await supabase.from('notification_records').insert({
            organization_id: orgId,
            channel: 'in-app',
            recipient: 'workspace-admins',
            subject: `Event processed: ${claimed.event_type}`,
            body: `Outbox event ${claimed.event_id} processed idempotently (attempt ${nextAttempts}).`,
            status: 'delivered',
            correlation_id: correlationId,
            trace_id: spanCtx.traceId,
            traceparent: spanCtx.traceparent,
          });
        }

        incrementTelemetryCounter('outboxProcessedTotal');
        return 'completed';
      } finally {
        recordDurationMetric('worker_outbox', performance.now() - started);
      }
    },
  );
}

export async function dispatchOutboxForOrganization(params: {
  organizationId: number;
  workerId?: string;
  simulateFailure?: boolean;
  leaseSeconds?: number;
}) {
  const cfg = loadRuntimeConfig();
  const workerId = params.workerId ?? cfg.WORKER_ID;
  const claimedEvents = await claimOutboxEventsAtomically({
    workerId,
    limit: 50,
    leaseSeconds: params.leaseSeconds ?? cfg.WORKER_LEASE_SECONDS,
    organizationId: params.organizationId,
  });

  const adaptersByOrg = new Map<number, Record<string, unknown>[]>();
  let completed = 0;
  let failed = 0;
  let skippedDuplicate = 0;

  for (const claimed of claimedEvents) {
    const result = await processClaimedOutboxEvent(claimed, {
      simulateFailure: params.simulateFailure,
      adaptersByOrg,
    });
    if (result === 'skippedDuplicate') {
      skippedDuplicate += 1;
      completed += 1;
    } else if (result === 'completed') {
      completed += 1;
    } else {
      failed += 1;
    }
  }

  return { scanned: claimedEvents.length, completed, failed, skippedDuplicate };
}

export async function processOutboxBatchAcrossTenants(params: {
  workerId: string;
  limit?: number;
  leaseSeconds?: number;
}) {
  const claimedEvents = await claimOutboxEventsAtomically({
    workerId: params.workerId,
    limit: params.limit ?? 50,
    leaseSeconds: params.leaseSeconds ?? 30,
    organizationId: null,
  });

  const adaptersByOrg = new Map<number, Record<string, unknown>[]>();
  let completed = 0;
  let failed = 0;
  let skippedDuplicate = 0;

  for (const claimed of claimedEvents) {
    const result = await processClaimedOutboxEvent(claimed, { adaptersByOrg });
    if (result === 'skippedDuplicate') {
      skippedDuplicate += 1;
      completed += 1;
    } else if (result === 'completed') {
      completed += 1;
    } else {
      failed += 1;
    }
  }

  return { scanned: claimedEvents.length, completed, failed, skippedDuplicate };
}

async function renewJobLease(params: {
  jobId: string;
  workerId: string;
  leaseSeconds: number;
}): Promise<void> {
  const supabase = getSupabaseAdmin();
  try {
    const { error } = await supabase.rpc('tx_heartbeat_background_job', {
      p_job_id: params.jobId,
      p_worker_id: params.workerId,
      p_lease_seconds: params.leaseSeconds,
    });
    if (error && isMissingRpcError(error)) {
      await supabase
        .from('background_jobs')
        .update({
          lease_expires_at: new Date(Date.now() + params.leaseSeconds * 1000).toISOString(),
          heartbeat_at: new Date().toISOString(),
        })
        .eq('id', params.jobId)
        .eq('status', 'running')
        .eq('lease_owner', params.workerId);
    }
  } catch {
    // Non-fatal lease heartbeat error
  }
}

function jobMatchesWorkerRouting(
  job: Record<string, unknown>,
  routing: {
    workerMode: 'cloud' | 'local';
    deviceId: string | null;
    capabilities: string[];
  },
): boolean {
  const target = String(job.execution_target ?? 'any');
  if (target !== 'any' && target !== routing.workerMode) {
    return false;
  }
  const targetDevice =
    typeof job.target_device_id === 'string' && job.target_device_id.trim()
      ? job.target_device_id.trim()
      : null;
  if (targetDevice && targetDevice !== routing.deviceId) {
    return false;
  }
  const required = Array.isArray(job.required_capabilities)
    ? job.required_capabilities.map((c) => String(c).trim().toLowerCase()).filter(Boolean)
    : [];
  if (required.length > 0) {
    const capSet = new Set(routing.capabilities.map((c) => c.trim().toLowerCase()));
    if (!required.every((cap) => capSet.has(cap))) {
      return false;
    }
  }
  return true;
}

async function claimBackgroundJobsAtomically(params: {
  workerId: string;
  limit: number;
  leaseSeconds: number;
  organizationId: number | null;
  workerMode?: 'cloud' | 'local';
  deviceId?: string | null;
  capabilities?: string[];
}): Promise<{ job: Record<string, unknown>; reclaimed: boolean }[]> {
  const supabase = getSupabaseAdmin();
  const cfg = loadRuntimeConfig();
  const workerMode = params.workerMode ?? cfg.WORKER_MODE;
  const deviceId =
    params.deviceId !== undefined
      ? params.deviceId
      : cfg.WORKER_DEVICE_ID
        ? cfg.WORKER_DEVICE_ID
        : null;
  const capabilities = params.capabilities ?? cfg.workerCapabilities;
  const started = performance.now();

  const { data: rpcRows, error: rpcErr } = await supabase.rpc('tx_claim_background_jobs', {
    p_worker_id: params.workerId,
    p_limit: params.limit,
    p_lease_seconds: params.leaseSeconds,
    p_organization_id: params.organizationId,
    p_worker_mode: workerMode,
    p_device_id: deviceId,
    p_capabilities: capabilities,
  });

  if (!rpcErr && Array.isArray(rpcRows)) {
    recordDurationMetric('db_claim', performance.now() - started);
    return (rpcRows as Record<string, unknown>[]).map((job) => ({
      job,
      reclaimed: Number(job.attempts ?? 1) > 1 && !job.last_error,
    }));
  }

  if (rpcErr && !isMissingRpcError(rpcErr)) {
    return [];
  }

  // Rolling-upgrade CAS fallback if migration 012/015 RPC is not yet present
  const leaseMs = params.leaseSeconds * 1000;
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();

  let query = supabase
    .from('background_jobs')
    .select('*')
    .in('status', ['queued', 'failed', 'running'])
    .order('created_at', { ascending: true })
    .limit(params.limit * 2);

  if (params.organizationId !== null) {
    query = query.eq('organization_id', params.organizationId);
  }

  const { data: candidateJobs, error } = await query;
  if (error) {
    return [];
  }

  const dueJobs = (candidateJobs ?? [])
    .filter((job) => {
      if (!jobMatchesWorkerRouting(job as Record<string, unknown>, { workerMode, deviceId, capabilities })) {
        return false;
      }
      if (job.status === 'running') {
        if (!job.lease_expires_at) return false;
        const leaseExpMs = Date.parse(String(job.lease_expires_at));
        return !Number.isNaN(leaseExpMs) && leaseExpMs <= nowMs;
      }
      if (!job.scheduled_at) return true;
      const schedMs = Date.parse(String(job.scheduled_at));
      return Number.isNaN(schedMs) || schedMs <= nowMs;
    })
    .slice(0, params.limit);

  const out: { job: Record<string, unknown>; reclaimed: boolean }[] = [];
  for (const job of dueJobs) {
    const nextAttempts = Number(job.attempts ?? 0) + 1;
    const leaseExpiresAt = new Date(Date.now() + leaseMs).toISOString();
    const isReclaim = job.status === 'running';

    let claimQuery = supabase
      .from('background_jobs')
      .update({
        status: 'running',
        attempts: nextAttempts,
        lease_owner: params.workerId,
        lease_expires_at: leaseExpiresAt,
        heartbeat_at: nowIso,
      })
      .eq('id', job.id)
      .eq('organization_id', job.organization_id);

    if (isReclaim) {
      claimQuery = claimQuery.eq('status', 'running').lte('lease_expires_at', nowIso);
    } else {
      claimQuery = claimQuery.in('status', ['queued', 'failed']);
    }

    const { data: claimed } = await claimQuery.select().maybeSingle();
    if (claimed) {
      out.push({ job: claimed as Record<string, unknown>, reclaimed: isReclaim });
    }
  }
  recordDurationMetric('db_claim', performance.now() - started);
  return out;
}

async function executeClaimedBackgroundJob(
  claimed: Record<string, unknown>,
  options: { workerId: string; leaseSeconds: number; wasReclaimed: boolean },
): Promise<'completed' | 'failed'> {
  const supabase = getSupabaseAdmin();
  const orgId = Number(claimed.organization_id);
  const correlationId = String(claimed.correlation_id ?? crypto.randomUUID());
  const rowTrace = resolveRowTrace(claimed);
  const nextAttempts = Number(claimed.attempts ?? 1);
  const maxAttempts = Number(claimed.max_attempts ?? 5);
  const started = performance.now();

  if (options.wasReclaimed) {
    incrementTelemetryCounter('jobsReclaimedTotal');
  }

  return runWithSpan(
    'worker.job.execute',
    {
      parentTraceparent: rowTrace.traceparent,
      correlationId,
      attributes: {
        'forgecore.organization_id': orgId,
        'forgecore.job_id': String(claimed.id),
        'forgecore.job_type': String(claimed.job_type),
        'forgecore.worker_id': options.workerId,
      },
    },
    async (spanCtx) => {
      const renewalIntervalMs = Math.max(2000, Math.floor((options.leaseSeconds * 1000) / 2));
      const leaseTimer = setInterval(() => {
        void renewJobLease({
          jobId: String(claimed.id),
          workerId: options.workerId,
          leaseSeconds: options.leaseSeconds,
        });
      }, renewalIntervalMs);
      leaseTimer.unref();

      try {
        const jobType = String(claimed.job_type);
        const payload = (claimed.payload_json ?? {}) as Record<string, unknown>;

        if (payload.simulateFailure === true) {
          throw new Error('Job execution simulated failure.');
        }

        if (jobType === 'outbox.dispatch') {
          await dispatchOutboxForOrganization({
            organizationId: orgId,
            workerId: options.workerId,
            leaseSeconds: options.leaseSeconds,
          });
        } else if (jobType === 'audit.digest') {
          await supabase.from('notification_records').insert({
            organization_id: orgId,
            channel: 'in-app',
            recipient: String(payload.recipient ?? 'workspace-admins'),
            subject: 'Scheduled audit digest ready',
            body: `Background digest job ${claimed.id} completed cleanly.`,
            status: 'delivered',
            correlation_id: correlationId,
            trace_id: spanCtx.traceId,
            traceparent: spanCtx.traceparent,
          });
        }

        await supabase
          .from('background_jobs')
          .update({
            status: 'completed',
            completed_at: new Date().toISOString(),
            heartbeat_at: new Date().toISOString(),
            lease_expires_at: null,
            last_error: null,
          })
          .eq('id', claimed.id)
          .eq('organization_id', orgId);

        incrementTelemetryCounter('jobsProcessedTotal');
        return 'completed';
      } catch (err) {
        const deadLetter = nextAttempts >= maxAttempts;
        const errMsg = err instanceof Error ? err.message : 'Background job failed.';
        await supabase
          .from('background_jobs')
          .update({
            status: deadLetter ? 'dead_letter' : 'failed',
            last_error: errMsg.slice(0, 240),
            scheduled_at: new Date(Date.now() + computeBackoffMs(nextAttempts)).toISOString(),
            lease_expires_at: null,
            heartbeat_at: new Date().toISOString(),
          })
          .eq('id', claimed.id)
          .eq('organization_id', orgId);
        incrementTelemetryCounter('jobsFailedTotal');
        return 'failed';
      } finally {
        clearInterval(leaseTimer);
        recordDurationMetric('worker_job', performance.now() - started);
      }
    },
  );
}

export async function processBackgroundJobsForOrganization(params: {
  organizationId: number;
  workerId?: string;
  leaseSeconds?: number;
  workerMode?: 'cloud' | 'local';
  deviceId?: string | null;
  capabilities?: string[];
}) {
  const cfg = loadRuntimeConfig();
  const workerId = params.workerId ?? cfg.WORKER_ID;
  const leaseSeconds = params.leaseSeconds ?? cfg.WORKER_LEASE_SECONDS;
  const claimedJobs = await claimBackgroundJobsAtomically({
    workerId,
    limit: 20,
    leaseSeconds,
    organizationId: params.organizationId,
    workerMode: params.workerMode ?? 'cloud',
    deviceId: params.deviceId ?? null,
    capabilities: params.capabilities ?? cfg.workerCapabilities,
  });

  let completed = 0;
  let failed = 0;
  let reclaimed = 0;

  for (const entry of claimedJobs) {
    if (entry.reclaimed) reclaimed += 1;
    const outcome = await executeClaimedBackgroundJob(entry.job, {
      workerId,
      leaseSeconds,
      wasReclaimed: entry.reclaimed,
    });
    if (outcome === 'completed') completed += 1;
    else failed += 1;
  }

  return { scanned: claimedJobs.length, completed, failed, reclaimed };
}

export async function processBackgroundJobsBatchAcrossTenants(params: {
  workerId: string;
  limit?: number;
  leaseSeconds?: number;
  workerMode?: 'cloud' | 'local';
  deviceId?: string | null;
  capabilities?: string[];
}) {
  const cfg = loadRuntimeConfig();
  const leaseSeconds = params.leaseSeconds ?? 30;
  const claimedJobs = await claimBackgroundJobsAtomically({
    workerId: params.workerId,
    limit: params.limit ?? 20,
    leaseSeconds,
    organizationId: null,
    workerMode: params.workerMode ?? cfg.WORKER_MODE,
    deviceId: params.deviceId !== undefined ? params.deviceId : cfg.WORKER_DEVICE_ID || null,
    capabilities: params.capabilities ?? cfg.workerCapabilities,
  });

  let completed = 0;
  let failed = 0;
  let reclaimed = 0;

  for (const entry of claimedJobs) {
    if (entry.reclaimed) reclaimed += 1;
    const outcome = await executeClaimedBackgroundJob(entry.job, {
      workerId: params.workerId,
      leaseSeconds,
      wasReclaimed: entry.reclaimed,
    });
    if (outcome === 'completed') completed += 1;
    else failed += 1;
  }

  return { scanned: claimedJobs.length, completed, failed, reclaimed };
}

export async function cleanupExpiredSecurityRecords(nowIso = new Date().toISOString()): Promise<{
  deletedRevokedSessions: number;
  deletedIdempotencyKeys: number;
}> {
  if (!isSupabaseServerConfigured()) {
    return { deletedRevokedSessions: 0, deletedIdempotencyKeys: 0 };
  }
  const supabase = getSupabaseAdmin();
  let deletedRevokedSessions = 0;
  let deletedIdempotencyKeys = 0;

  try {
    const { data: revokedRows, error: revErr } = await supabase
      .from('revoked_sessions')
      .delete()
      .lte('expires_at', nowIso)
      .select('id');
    if (!revErr && Array.isArray(revokedRows)) {
      deletedRevokedSessions = revokedRows.length;
    }
  } catch {
    // Non-fatal if table does not exist yet
  }

  try {
    const { data: idempRows, error: idempErr } = await supabase
      .from('idempotency_keys')
      .delete()
      .lte('expires_at', nowIso)
      .select('id');
    if (!idempErr && Array.isArray(idempRows)) {
      deletedIdempotencyKeys = idempRows.length;
    }
  } catch {
    // Non-fatal if table does not exist yet
  }

  return { deletedRevokedSessions, deletedIdempotencyKeys };
}

let workerRunning = false;

export async function sweepPendingOutbox(): Promise<void> {
  if (workerRunning || !isSupabaseServerConfigured()) return;
  workerRunning = true;
  const cfg = loadRuntimeConfig();
  try {
    await cleanupExpiredSecurityRecords();
    await processOutboxBatchAcrossTenants({
      workerId: `${cfg.WORKER_ID}-api-sweep`,
      limit: 25,
      leaseSeconds: cfg.WORKER_LEASE_SECONDS,
    });
    await processBackgroundJobsBatchAcrossTenants({
      workerId: `${cfg.WORKER_ID}-api-sweep`,
      limit: 20,
      leaseSeconds: cfg.WORKER_LEASE_SECONDS,
      workerMode: 'cloud',
      deviceId: null,
      capabilities: cfg.workerCapabilities,
    });
  } catch {
    // Worker sweep stays non-fatal if upstream DB is briefly unavailable
  } finally {
    workerRunning = false;
  }
}
