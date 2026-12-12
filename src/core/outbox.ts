import crypto from 'node:crypto';
import { getSupabaseAdmin, isSupabaseServerConfigured } from '../lib/supabase-admin.ts';
import { assertPublicWebhookTarget, signWebhookPayload } from './security.ts';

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
    const signature = signWebhookPayload(body);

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
}) {
  const supabase = getSupabaseAdmin();
  const { data: pending, error } = await supabase
    .from('outbox_events')
    .select('*')
    .eq('organization_id', params.organizationId)
    .eq('status', 'pending');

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

  const events = pending ?? [];
  let completed = 0;
  let failed = 0;

  for (const evt of events) {
    const nextAttempts = Number(evt.attempts) + 1;
    if (params.simulateFailure) {
      await supabase
        .from('outbox_events')
        .update({
          status: 'failed',
          attempts: nextAttempts,
          last_error: 'Simulated downstream integration timeout (bounded backoff ready).',
        })
        .eq('id', evt.id)
        .eq('organization_id', params.organizationId);
      failed += 1;
      continue;
    }

    let deliveryFailures = 0;
    const failureNotes: string[] = [];

    for (const adapter of externalAdapters) {
      const outcome = await deliverWebhookEvent({
        endpoint: String(adapter.endpoint),
        eventId: String(evt.event_id),
        eventType: String(evt.event_type),
        correlationId: String(evt.correlation_id),
        organizationId: params.organizationId,
        payload: (evt.payload_json ?? {}) as Record<string, unknown>,
      });

      await supabase
        .from('integration_records')
        .update({
          status: outcome.ok ? 'succeeded' : 'failed',
          attempts: Number(adapter.attempts ?? 0) + 1,
          last_outcome: `${evt.event_type}: ${outcome.detail}`,
          correlation_id: String(evt.correlation_id),
        })
        .eq('id', adapter.id)
        .eq('organization_id', params.organizationId);

      if (!outcome.ok) {
        deliveryFailures += 1;
        failureNotes.push(`${adapter.adapter_key}: ${outcome.detail}`);
      }
    }

    if (deliveryFailures > 0) {
      await supabase
        .from('outbox_events')
        .update({
          status: 'failed',
          attempts: nextAttempts,
          last_error: failureNotes.join('; ').slice(0, 240),
        })
        .eq('id', evt.id)
        .eq('organization_id', params.organizationId);
      failed += 1;
      continue;
    }

    await supabase
      .from('outbox_events')
      .update({
        status: 'completed',
        attempts: nextAttempts,
        last_error: null,
        processed_at: new Date().toISOString(),
      })
      .eq('id', evt.id)
      .eq('organization_id', params.organizationId);

    await supabase.from('integration_records').insert({
      organization_id: params.organizationId,
      adapter_key: 'outbox.dispatcher',
      endpoint: `event://${evt.event_type}`,
      status: 'succeeded',
      attempts: nextAttempts,
      last_outcome:
        externalAdapters.length > 0
          ? `Delivered ${evt.event_id} to ${externalAdapters.length} webhook(s).`
          : `Dispatched ${evt.event_id} cleanly.`,
      correlation_id: String(evt.correlation_id),
    });

    if (evt.event_type === 'record.created' || evt.event_type === 'member.invited') {
      await supabase.from('notification_records').insert({
        organization_id: params.organizationId,
        channel: 'in-app',
        recipient: 'workspace-admins',
        subject: `Event processed: ${evt.event_type}`,
        body: `Outbox event ${evt.event_id} processed idempotently (attempt ${nextAttempts}).`,
        status: 'delivered',
        correlation_id: String(evt.correlation_id),
      });
    }

    completed += 1;
  }

  return { scanned: events.length, completed, failed };
}

let workerRunning = false;

export async function sweepPendingOutbox(): Promise<void> {
  if (workerRunning || !isSupabaseServerConfigured()) return;
  workerRunning = true;
  try {
    const supabase = getSupabaseAdmin();
    const { data: rows } = await supabase
      .from('outbox_events')
      .select('organization_id')
      .eq('status', 'pending')
      .limit(25);

    const orgIds = [...new Set((rows ?? []).map((r) => Number(r.organization_id)))];
    for (const orgId of orgIds) {
      await dispatchOutboxForOrganization({ organizationId: orgId });
    }
  } catch {
    // Worker sweep stays non-fatal if upstream DB is briefly unavailable
  } finally {
    workerRunning = false;
  }
}
