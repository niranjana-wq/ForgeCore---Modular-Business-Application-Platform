import { getSupabaseAdmin } from '../lib/supabase-admin.ts';
import { scrubMetadata } from './security.ts';
import { getActiveTraceContext } from './telemetry.ts';

export async function recordAuditEvent(params: {
  organizationId: number;
  actorUserId?: number | null;
  actorEmail: string;
  action: string;
  resourceType: string;
  resourceId: string;
  correlationId: string;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  const supabase = getSupabaseAdmin();
  const trace = getActiveTraceContext();
  const { error } = await supabase.from('audit_logs').insert({
    organization_id: params.organizationId,
    actor_user_id: params.actorUserId ?? null,
    actor_email: params.actorEmail,
    action: params.action,
    resource_type: params.resourceType,
    resource_id: params.resourceId,
    correlation_id: params.correlationId,
    trace_id: trace?.traceId ?? null,
    traceparent: trace?.traceparent ?? null,
    metadata_json: scrubMetadata(params.metadata ?? {}),
  });

  if (error) {
    console.error('Audit log insert failed:', error.code, error.message);
    throw new Error('Failed to write audit log.');
  }
}
