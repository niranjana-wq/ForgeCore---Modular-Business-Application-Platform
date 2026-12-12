import { createEventEnvelope, type EventEnvelope } from '../../../packages/contracts/src/index.ts';
import type { PermissionSpec } from '../../../packages/authorization/src/index.ts';
import type { ModuleManifest } from '../../../packages/module-sdk/src/index.ts';

export const LEADFLOW_MANIFEST: ModuleManifest = {
  id: 'variation.leadflow',
  version: '1.0.0',
  name: 'LeadFlow HVAC & Plumbing CRM',
  description: 'Independent HVAC & plumbing lead pipeline, estimation, and follow-up application built on ForgeCore.',
  dependencies: [],
  coreCompatibility: '>=1.0.0 <2.0.0',
  permissions: ['leads.create', 'leads.read', 'leads.assign', 'leads.estimate', 'leads.close'],
  migrations: ['001_forgecore_schema.sql'],
  routes: ['/api/v1/tenants/records?moduleKey=variation.leadflow'],
  uiEntries: ['RecordsVariationView'],
  platformSupport: ['web', 'api'],
  license: 'MIT',
  isBuiltIn: true,
};

export const LEADFLOW_PERMISSIONS: PermissionSpec[] = [
  { key: 'leads.create', scope: 'leadflow', description: 'Create new HVAC/plumbing leads' },
  { key: 'leads.read', scope: 'leadflow', description: 'View tenant leads and estimates' },
  { key: 'leads.assign', scope: 'leadflow', description: 'Assign leads to estimators' },
  { key: 'leads.estimate', scope: 'leadflow', description: 'Send service estimates to prospects' },
  { key: 'leads.close', scope: 'leadflow', description: 'Mark leads as won or lost' },
];

export type LeadStage = 'new' | 'qualified' | 'estimate_sent' | 'won' | 'lost';

const ALLOWED_TRANSITIONS: Record<LeadStage, LeadStage[]> = {
  new: ['qualified', 'lost'],
  qualified: ['estimate_sent', 'lost'],
  estimate_sent: ['won', 'lost'],
  won: [],
  lost: ['new'],
};

export interface LeadRecord {
  id: string;
  organizationId: number;
  title: string;
  stage: LeadStage;
  serviceType: string;
  estimatedValue: number;
  source: string;
  assigneeEmail?: string;
}

export function canTransitionLeadStage(from: LeadStage, to: LeadStage): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function transitionLeadStage(lead: LeadRecord, nextStage: LeadStage): LeadRecord {
  if (!canTransitionLeadStage(lead.stage, nextStage)) {
    throw new Error(`Invalid LeadFlow stage transition from "${lead.stage}" to "${nextStage}".`);
  }
  return { ...lead, stage: nextStage };
}

export function createLeadAssignedEvent(params: {
  organizationId: number;
  actorUserId: number;
  correlationId: string;
  leadId: string;
  assigneeEmail: string;
}): EventEnvelope {
  return createEventEnvelope({
    eventType: 'leadflow.lead.assigned',
    organizationId: params.organizationId,
    actorUserId: params.actorUserId,
    correlationId: params.correlationId,
    payload: {
      leadId: params.leadId,
      assigneeEmail: params.assigneeEmail,
    },
  });
}

export function renderLeadAssignmentNotification(vars: {
  leadTitle: string;
  assigneeEmail: string;
  estimatedValue?: number;
}) {
  return {
    subject: `New Lead Assigned: ${vars.leadTitle}`,
    body: `Lead "${vars.leadTitle}" (est. $${vars.estimatedValue ?? 0}) has been assigned to ${vars.assigneeEmail}.`,
  };
}
