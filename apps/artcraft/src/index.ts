import { createEventEnvelope, type EventEnvelope } from '../../../packages/contracts/src/index.ts';
import type { PermissionSpec } from '../../../packages/authorization/src/index.ts';
import type { ModuleManifest } from '../../../packages/module-sdk/src/index.ts';

export const ARTCRAFT_MANIFEST: ModuleManifest = {
  id: 'variation.artcraft',
  version: '1.0.0',
  name: 'ArtCraft Creative Studio',
  description:
    'Independent creative studio brief, production pipeline, and client proofing application built on ForgeCore.',
  dependencies: [],
  coreCompatibility: '>=1.0.0 <2.0.0',
  permissions: ['artcraft.read', 'artcraft.create', 'artcraft.review', 'artcraft.publish'],
  migrations: ['001_forgecore_schema.sql', '016_m5_artcraft_profile.sql'],
  routes: ['/api/v1/tenants/records?moduleKey=variation.artcraft'],
  uiEntries: ['RecordsVariationView'],
  platformSupport: ['web', 'api', 'desktop'],
  license: 'MIT',
  isBuiltIn: true,
};

export const ARTCRAFT_PERMISSIONS: PermissionSpec[] = [
  { key: 'artcraft.read', scope: 'artcraft', description: 'View creative studio projects and specs' },
  {
    key: 'artcraft.create',
    scope: 'artcraft',
    description: 'Create and update creative briefs and studio deliverables',
  },
  {
    key: 'artcraft.review',
    scope: 'artcraft',
    description: 'Submit studio deliverables for client proofing and review',
  },
  {
    key: 'artcraft.publish',
    scope: 'artcraft',
    description: 'Approve final creative assets, publish deliverables, or archive projects',
  },
];

export type ArtCraftStage =
  | 'concept'
  | 'sketch'
  | 'in_production'
  | 'client_review'
  | 'approved'
  | 'archived';

const ALLOWED_ARTCRAFT_TRANSITIONS: Record<ArtCraftStage, ArtCraftStage[]> = {
  concept: ['sketch', 'in_production', 'archived'],
  sketch: ['in_production', 'concept', 'archived'],
  in_production: ['client_review', 'sketch', 'archived'],
  client_review: ['approved', 'in_production', 'archived'],
  approved: ['archived', 'in_production'],
  archived: ['concept'],
};

export interface ArtCraftProjectRecord {
  id: string;
  organizationId: number;
  title: string;
  stage: ArtCraftStage;
  medium: string;
  dimensions?: string;
  clientEmail?: string;
  paletteNotes?: string;
  targetDelivery?: string;
}

export function canTransitionArtCraftStage(from: ArtCraftStage, to: ArtCraftStage): boolean {
  const allowed = ALLOWED_ARTCRAFT_TRANSITIONS[from];
  return Array.isArray(allowed) ? allowed.includes(to) : false;
}

export function transitionArtCraftStage(
  project: ArtCraftProjectRecord,
  nextStage: ArtCraftStage,
): ArtCraftProjectRecord {
  if (!canTransitionArtCraftStage(project.stage, nextStage)) {
    throw new Error(
      `Invalid ArtCraft stage transition from "${project.stage}" to "${nextStage}".`,
    );
  }
  return { ...project, stage: nextStage };
}

export function createArtCraftDeliverableEvent(params: {
  organizationId: number;
  actorUserId: number;
  correlationId: string;
  projectId: string;
  stage: ArtCraftStage;
  clientEmail?: string;
}): EventEnvelope {
  return createEventEnvelope({
    eventType: `artcraft.project.${params.stage}`,
    organizationId: params.organizationId,
    actorUserId: params.actorUserId,
    correlationId: params.correlationId,
    payload: {
      projectId: params.projectId,
      stage: params.stage,
      ...(params.clientEmail ? { clientEmail: params.clientEmail } : {}),
    },
  });
}

export function renderArtCraftReviewNotification(vars: {
  projectTitle: string;
  medium: string;
  clientEmail: string;
}) {
  return {
    subject: `Client Proof Ready: ${vars.projectTitle}`,
    body: `Studio deliverable "${vars.projectTitle}" (${vars.medium}) is ready for review by ${vars.clientEmail}.`,
  };
}
