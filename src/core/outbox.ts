import crypto from 'node:crypto';
import { getSupabaseAdmin, isSupabaseServerConfigured } from '../lib/supabase-admin.ts';
import {
  assertPublicWebhookTarget,
  decryptCredential,
  signWebhookPayload,
} from './security.ts';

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

export async function enqueueOutboxEvent(params: {
  organizationId: number;
  eventType: string;
  correlationId: string;
  payload: Record<string, unknown>;
}) {
  const supabase = getSupabaseAdmin();
  const eventId = crypto.randomUUID();
  const { data, error } = await supabase
    .from('outbox_events')
    .insert({
      event_id: eventId,
      organization_id: params.organizationId,
      event_type: params.eventType,
      version: '1.0',
      correlation_id: params.correlationId,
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

export async function dispatchOutboxForOrganization(params: {
  organizationId: number;
  simulateFailure?: boolean;
  leaseSeconds?: number;
}) {
  const supabase = getSupabaseAdmin();
  const leaseMs = (params.leaseSeconds ?? 30) * 1000;
  const { data: candidates, error } = await supabase
    .from('outbox_events')
    .select('*')
    .eq('organization_id', params.organizationId)
    .in('status', ['pending', 'failed', 'processing'])
    .order('id', { ascending: true })
    .limit(50);

  if (error) throw new Error('Failed to query pending outbox events.');

  const { data: adapters } = await supabase
    .from('integration_records')
    .select('*')
    .eq('organization_id', params.organizationId)
    .neq('adapter_key', 'outbox.dispatcher');

  const externalAdapters = (adapters ?? []).filter((a) => {
    const ep = String(a.endpoint ?? '');
    return (
      (ep.startsWith('https://') || ep.startsWith('http://')) &&
      !ep.includes('.example.internal')
    );
  });

  const nowMs = Date.now();
  const events = (candidates ?? []).filter((evt) => {
    if (evt.status === 'processing') {
      // Only reclaim 'processing' rows whose worker lease has expired
      if (!evt.next_attempt_at) return false;
      const leaseExpMs = Date.parse(String(evt.next_attempt_at));
      return !Number.isNaN(leaseExpMs) && leaseExpMs <= nowMs;
    }
    if (!evt.next_attempt_at) return true;
    const nextMs = Date.parse(String(evt.next_attempt_at));
    return Number.isNaN(nextMs) || nextMs <= nowMs;
  });

  let completed = 0;
  let failed = 0;
  let skippedDuplicate = 0;

  for (const evt of events) {
    const leaseExpiresIso = new Date(Date.now() + leaseMs).toISOString();
    const claimPayload: Record<string, unknown> = { status: 'processing' };
    if ('next_attempt_at' in evt) {
      claimPayload.next_attempt_at = leaseExpiresIso;
    }

    let claimQuery = supabase
      .from('outbox_events')
      .update(claimPayload)
      .eq('id', evt.id)
      .eq('organization_id', params.organizationId)
      .eq('status', String(evt.status));
    if (evt.status === 'processing' && evt.next_attempt_at) {
      claimQuery = claimQuery.eq('next_attempt_at', String(evt.next_attempt_at));
    }
    const { data: claimed } = await claimQuery.select().maybeSingle();
    if (!claimed) continue;

    const nextAttempts = Number(claimed.attempts) + 1;
    const maxAttempts = Number(claimed.max_attempts ?? 5);

    if (params.simulateFailure) {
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
        .eq('organization_id', params.organizationId);
      if (failErr && deadLetter) {
        await supabase
          .from('outbox_events')
          .update({
            status: 'failed',
            attempts: nextAttempts,
            last_error: 'Simulated downstream integration timeout (bounded backoff ready).',
          })
          .eq('id', claimed.id)
          .eq('organization_id', params.organizationId);
      }
      failed += 1;
      continue;
    }

    // Check idempotent consumer ledger BEFORE firing external webhooks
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
        .eq('organization_id', params.organizationId);
      skippedDuplicate += 1;
      completed += 1;
      continue;
    }

    let deliveryFailures = 0;
    const failureNotes: string[] = [];

    for (const adapter of externalAdapters) {
      const outcome = await deliverWebhookEvent({
        endpoint: String(adapter.endpoint),
        eventId: String(claimed.event_id),
        eventType: String(claimed.event_type),
        correlationId: String(claimed.correlation_id),
        organizationId: params.organizationId,
        payload: (claimed.payload_json ?? {}) as Record<string, unknown>,
        signingSecret: resolveAdapterSigningSecret(adapter as Record<string, unknown>),
      });

      const nextAdapterAttempts = Number(adapter.attempts ?? 0) + 1;
      adapter.attempts = nextAdapterAttempts;
      await supabase
        .from('integration_records')
        .update({
          status: outcome.ok ? 'succeeded' : 'failed',
          attempts: nextAdapterAttempts,
          last_outcome: `${claimed.event_type}: ${outcome.detail}`,
          correlation_id: String(claimed.correlation_id),
        })
        .eq('id', adapter.id)
        .eq('organization_id', params.organizationId);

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
        .eq('organization_id', params.organizationId);
      if (updErr && deadLetter) {
        await supabase
          .from('outbox_events')
          .update({
            status: 'failed',
            attempts: nextAttempts,
            last_error: failureNotes.join('; ').slice(0, 240),
          })
          .eq('id', claimed.id)
          .eq('organization_id', params.organizationId);
      }
      failed += 1;
      continue;
    }

    await supabase
      .from('processed_events')
      .upsert(
        {
          organization_id: params.organizationId,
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
      .eq('organization_id', params.organizationId);

    await supabase.from('integration_records').insert({
      organization_id: params.organizationId,
      adapter_key: 'outbox.dispatcher',
      endpoint: `event://${claimed.event_type}`,
      status: 'succeeded',
      attempts: nextAttempts,
      last_outcome:
        externalAdapters.length > 0
          ? `Delivered ${claimed.event_id} to ${externalAdapters.length} webhook(s).`
          : `Dispatched ${claimed.event_id} cleanly.`,
      correlation_id: String(claimed.correlation_id),
    });

    if (claimed.event_type === 'record.created' || claimed.event_type === 'member.invited') {
      await supabase.from('notification_records').insert({
        organization_id: params.organizationId,
        channel: 'in-app',
        recipient: 'workspace-admins',
        subject: `Event processed: ${claimed.event_type}`,
        body: `Outbox event ${claimed.event_id} processed idempotently (attempt ${nextAttempts}).`,
        status: 'delivered',
        correlation_id: String(claimed.correlation_id),
      });
    }

    completed += 1;
  }

  return { scanned: events.length, completed, failed, skippedDuplicate };
}

export async function processBackgroundJobsForOrganization(params: {
  organizationId: number;
  workerId?: string;
  leaseSeconds?: number;
}) {
  const supabase = getSupabaseAdmin();
  const workerId = params.workerId ?? 'worker-local-1';
  const leaseMs = (params.leaseSeconds ?? 30) * 1000;
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();

  const { data: candidateJobs, error } = await supabase
    .from('background_jobs')
    .select('*')
    .eq('organization_id', params.organizationId)
    .in('status', ['queued', 'failed', 'running'])
    .order('created_at', { ascending: true })
    .limit(20);

  if (error) {
    return { scanned: 0, completed: 0, failed: 0, reclaimed: 0 };
  }

  const dueJobs = (candidateJobs ?? []).filter((job) => {
    if (job.status === 'running') {
      if (!job.lease_expires_at) return false;
      const leaseExpMs = Date.parse(String(job.lease_expires_at));
      return !Number.isNaN(leaseExpMs) && leaseExpMs <= nowMs;
    }
    if (!job.scheduled_at) return true;
    const schedMs = Date.parse(String(job.scheduled_at));
    return Number.isNaN(schedMs) || schedMs <= nowMs;
  });

  let completed = 0;
  let failed = 0;
  let reclaimed = 0;

  for (const job of dueJobs) {
    const nextAttempts = Number(job.attempts ?? 0) + 1;
    const maxAttempts = Number(job.max_attempts ?? 5);
    const leaseExpiresAt = new Date(Date.now() + leaseMs).toISOString();
    const isReclaim = job.status === 'running';

    let claimQuery = supabase
      .from('background_jobs')
      .update({
        status: 'running',
        attempts: nextAttempts,
        lease_owner: workerId,
        lease_expires_at: leaseExpiresAt,
        heartbeat_at: nowIso,
      })
      .eq('id', job.id)
      .eq('organization_id', params.organizationId);

    if (isReclaim) {
      claimQuery = claimQuery
        .eq('status', 'running')
        .lte('lease_expires_at', nowIso);
    } else {
      claimQuery = claimQuery.in('status', ['queued', 'failed']);
    }

    const { data: claimed } = await claimQuery.select().maybeSingle();
    if (!claimed) continue;
    if (isReclaim) reclaimed += 1;

    try {
      const jobType = String(claimed.job_type);
      const payload = (claimed.payload_json ?? {}) as Record<string, unknown>;

      if (payload.simulateFailure === true) {
        throw new Error('Job execution simulated failure.');
      }

      if (jobType === 'outbox.dispatch') {
        await dispatchOutboxForOrganization({
          organizationId: params.organizationId,
          leaseSeconds: params.leaseSeconds,
        });
      } else if (jobType === 'audit.digest') {
        await supabase.from('notification_records').insert({
          organization_id: params.organizationId,
          channel: 'in-app',
          recipient: String(payload.recipient ?? 'workspace-admins'),
          subject: 'Scheduled audit digest ready',
          body: `Background digest job ${claimed.id} completed cleanly.`,
          status: 'delivered',
          correlation_id: String(claimed.correlation_id),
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
        .eq('organization_id', params.organizationId);

      completed += 1;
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
        .eq('organization_id', params.organizationId);
      failed += 1;
    }
  }

  return { scanned: dueJobs.length, completed, failed, reclaimed };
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
  try {
    await cleanupExpiredSecurityRecords();
    const supabase = getSupabaseAdmin();
    const { data: rows } = await supabase
      .from('outbox_events')
      .select('organization_id')
      .in('status', ['pending', 'failed', 'processing'])
      .limit(25);

    const outboxOrgIds = (rows ?? []).map((r) => Number(r.organization_id));

    const { data: jobRows } = await supabase
      .from('background_jobs')
      .select('organization_id')
      .in('status', ['queued', 'failed', 'running'])
      .limit(25)
      .then((res) => res, () => ({ data: [] as { organization_id: number }[] }));

    const jobOrgIds = (jobRows ?? []).map((r) => Number(r.organization_id));
    const orgIds = [...new Set([...outboxOrgIds, ...jobOrgIds])];

    for (const orgId of orgIds) {
      await dispatchOutboxForOrganization({ organizationId: orgId });
      await processBackgroundJobsForOrganization({ organizationId: orgId });
    }
  } catch {
    // Worker sweep stays non-fatal if upstream DB is briefly unavailable
  } finally {
    workerRunning = false;
  }
}
