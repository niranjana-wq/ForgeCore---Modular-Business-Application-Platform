import crypto from 'node:crypto';
import type { Router } from 'express';
import { getSupabaseAdmin } from '../lib/supabase-admin.ts';
import { sendApiError, type AuthRequest } from '../middleware/auth.ts';
import { requirePermission } from './tenancy.ts';
import { isMissingMigrationTableError } from './db-errors.ts';
import { recordAuditEvent } from './audit.ts';
import {
  extractCustomFieldsFromConfig,
  mergeVariationCatalog,
  resolveTenantQuotas,
} from '../apps/variations/registry.ts';
import {
  AiConfigurationError,
  extractStructuredRecord,
  type AiSourceType,
} from './ai-extractor.ts';
import { validateRecordCreateRules } from './record-validation.ts';

function formatAiReviewItem(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    organizationId: Number(row.organization_id),
    sourceType: String(row.source_type) as AiSourceType,
    targetModuleKey: String(row.target_module_key),
    sourceFilename: row.source_filename ? String(row.source_filename) : null,
    sourceMimeType: row.source_mime_type ? String(row.source_mime_type) : null,
    rawTranscript: String(row.raw_transcript ?? ''),
    extractedTitle: String(row.extracted_title),
    extractedStatus: String(row.extracted_status),
    extractedDataJson: (row.extracted_data_json ?? {}) as Record<string, unknown>,
    confidence: Number(row.confidence ?? 0),
    modelUsed: String(row.model_used),
    status: String(row.status) as 'pending_review' | 'approved' | 'rejected',
    approvedRecordId: row.approved_record_id ? Number(row.approved_record_id) : null,
    reviewedByUid: row.reviewed_by_uid ? String(row.reviewed_by_uid) : null,
    reviewedAt: row.reviewed_at ? String(row.reviewed_at) : null,
    reviewNote: row.review_note ? String(row.review_note) : null,
    correlationId: String(row.correlation_id),
    createdByUid: String(row.created_by_uid),
    createdAt: String(row.created_at),
  };
}

export function registerAiRoutes(tenantRouter: Router): void {
  tenantRouter.post('/ai/extract', requirePermission('records.write'), async (req: AuthRequest, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const orgId = req.tenant!.organizationId;
      const sourceType =
        typeof req.body?.sourceType === 'string' ? (req.body.sourceType.trim() as AiSourceType) : '';
      if (!['ocr_image', 'ocr_document', 'voice_audio', 'text_note'].includes(sourceType)) {
        sendApiError(
          res,
          400,
          'VALIDATION_ERROR',
          'sourceType must be one of ocr_image, ocr_document, voice_audio, or text_note.',
          req.correlationId,
        );
        return;
      }

      const targetModuleKey =
        typeof req.body?.targetModuleKey === 'string' && req.body.targetModuleKey.trim()
          ? req.body.targetModuleKey.trim()
          : 'core.records';
      const contentBase64 =
        typeof req.body?.contentBase64 === 'string'
          ? req.body.contentBase64.replace(/^data:[^;]+;base64,/, '').trim()
          : '';
      const textInput = typeof req.body?.textInput === 'string' ? req.body.textInput.trim() : '';
      const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType.trim() : undefined;
      const filename =
        typeof req.body?.filename === 'string' && req.body.filename.trim()
          ? req.body.filename.trim().slice(0, 180)
          : null;

      if (sourceType === 'text_note' && !textInput) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'textInput is required for text_note extraction.', req.correlationId);
        return;
      }
      if (sourceType !== 'text_note' && !contentBase64) {
        sendApiError(
          res,
          400,
          'VALIDATION_ERROR',
          `contentBase64 is required for ${sourceType} extraction.`,
          req.correlationId,
        );
        return;
      }
      if (contentBase64.length > 14_000_000) {
        sendApiError(res, 413, 'PAYLOAD_TOO_LARGE', 'Captured file exceeds 10 MB limit.', req.correlationId);
        return;
      }

      // Check target module create permission early so unauthorized users cannot capture into restricted modules
      const perms = req.tenant!.permissions;
      if (targetModuleKey === 'variation.leadflow' && !perms.includes('leads.create')) {
        sendApiError(res, 403, 'FORBIDDEN', 'Missing required permission "leads.create".', req.correlationId);
        return;
      }
      if (
        targetModuleKey === 'variation.hrflow' &&
        !perms.includes('leave.request') &&
        !perms.includes('employees.write') &&
        !perms.includes('attendance.record')
      ) {
        sendApiError(res, 403, 'FORBIDDEN', 'Missing HRFlow write permission.', req.correlationId);
        return;
      }
      if (targetModuleKey === 'variation.artcraft' && !perms.includes('artcraft.create')) {
        sendApiError(res, 403, 'FORBIDDEN', 'Missing required permission "artcraft.create".', req.correlationId);
        return;
      }

      const { data: modRows } = await supabase
        .from('tenant_modules')
        .select('module_key, config_json')
        .eq('organization_id', orgId);

      const modules = (modRows ?? []).map((m) => ({
        moduleKey: String(m.module_key),
        configJson: (m.config_json ?? {}) as Record<string, unknown>,
      }));
      const catalog = mergeVariationCatalog(modules);
      const descriptor = catalog.find((v) => v.moduleKey === targetModuleKey);
      if (!descriptor) {
        sendApiError(
          res,
          404,
          'MODULE_NOT_FOUND',
          `Variation module "${targetModuleKey}" was not found for this organization.`,
          req.correlationId,
        );
        return;
      }
      const modRow = modules.find((m) => m.moduleKey === targetModuleKey);
      const customFields = extractCustomFieldsFromConfig(modRow?.configJson);
      const fields = [...descriptor.fields, ...customFields];

      const extracted = await extractStructuredRecord({
        sourceType: sourceType as AiSourceType,
        mimeType,
        contentBase64,
        textInput,
        moduleSpec: {
          moduleKey: descriptor.moduleKey,
          appName: descriptor.appName,
          recordNoun: descriptor.recordNoun,
          statuses: descriptor.statuses,
          fields: fields.map((f) => ({
            key: f.key,
            label: f.label,
            type: f.type,
            options: f.options,
          })),
        },
      });

      const { data: inserted, error } = await supabase
        .from('ai_review_items')
        .insert({
          organization_id: orgId,
          source_type: sourceType,
          target_module_key: targetModuleKey,
          source_filename: filename,
          source_mime_type: mimeType ?? null,
          raw_transcript: extracted.rawTranscript,
          extracted_title: extracted.extractedTitle,
          extracted_status: extracted.extractedStatus,
          extracted_data_json: extracted.extractedDataJson,
          confidence: extracted.confidence,
          model_used: extracted.modelUsed,
          status: 'pending_review',
          correlation_id: req.correlationId ?? 'ai',
          created_by_uid: req.user!.uid,
        })
        .select()
        .single();

      if (error || !inserted) {
        if (isMissingMigrationTableError(error)) {
          sendApiError(
            res,
            503,
            'MIGRATION_REQUIRED',
            'Run supabase/migrations/014_m3_ai_extraction_and_review.sql in Supabase SQL Editor to enable AI capture & review.',
            req.correlationId,
          );
          return;
        }
        throw new Error(error?.message || 'Failed to store AI review item.');
      }

      await recordAuditEvent({
        organizationId: orgId,
        actorUserId: req.internalUserId,
        actorEmail: req.user!.email,
        action: 'AI_EXTRACTION_CREATED',
        resourceType: 'ai_review_item',
        resourceId: String(inserted.id),
        correlationId: req.correlationId ?? 'ai',
        metadata: {
          source_type: sourceType,
          target_module_key: targetModuleKey,
          model_used: extracted.modelUsed,
          confidence: extracted.confidence,
        },
      });

      res.status(201).json({
        reviewItem: formatAiReviewItem(inserted as Record<string, unknown>),
        correlation_id: req.correlationId,
      });
    } catch (error) {
      if (error instanceof AiConfigurationError) {
        sendApiError(res, 503, error.code, error.message, req.correlationId);
        return;
      }
      console.error('AI extraction failed:', error);
      sendApiError(
        res,
        502,
        'AI_EXTRACTION_FAILED',
        error instanceof Error ? error.message : 'Multimodal AI extraction failed.',
        req.correlationId,
      );
    }
  });

  tenantRouter.get('/ai/reviews', requirePermission('records.read'), async (req: AuthRequest, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const orgId = req.tenant!.organizationId;
      const statusParam = typeof req.query.status === 'string' ? req.query.status.trim() : 'all';

      let query = supabase
        .from('ai_review_items')
        .select('*')
        .eq('organization_id', orgId)
        .order('id', { ascending: false })
        .limit(100);

      if (statusParam !== 'all') {
        query = query.eq('status', statusParam);
      }

      const { data: rows, error } = await query;
      if (error) {
        if (isMissingMigrationTableError(error)) {
          res.json({ reviewItems: [], migrationRequired: true, correlation_id: req.correlationId });
          return;
        }
        throw new Error(error.message || 'Failed to load AI review queue.');
      }

      const hasEmployeesRead = req.tenant!.permissions.includes('employees.read');
      const hasLeadsRead = req.tenant!.permissions.includes('leads.read');
      const hasArtCraftRead = req.tenant!.permissions.includes('artcraft.read');
      const filtered = (rows ?? []).filter((r) => {
        const mod = String(r.target_module_key);
        if (mod === 'variation.hrflow' && !hasEmployeesRead) return false;
        if (mod === 'variation.leadflow' && !hasLeadsRead) return false;
        if (mod === 'variation.artcraft' && !hasArtCraftRead) return false;
        return true;
      });

      res.json({
        reviewItems: filtered.map((r) => formatAiReviewItem(r as Record<string, unknown>)),
        migrationRequired: false,
        correlation_id: req.correlationId,
      });
    } catch (error) {
      console.error('Failed to query AI reviews:', error);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to query AI review queue.', req.correlationId);
    }
  });

  tenantRouter.post(
    '/ai/reviews/:reviewId/approve',
    requirePermission('records.write'),
    async (req: AuthRequest, res) => {
      try {
        const supabase = getSupabaseAdmin();
        const orgId = req.tenant!.organizationId;
        const reviewId = Number(req.params.reviewId);
        if (!Number.isInteger(reviewId) || reviewId <= 0) {
          sendApiError(res, 400, 'VALIDATION_ERROR', 'Valid review ID is required.', req.correlationId);
          return;
        }

        const { data: reviewRow, error: lookupErr } = await supabase
          .from('ai_review_items')
          .select('*')
          .eq('id', reviewId)
          .eq('organization_id', orgId)
          .maybeSingle();

        if (lookupErr && isMissingMigrationTableError(lookupErr)) {
          sendApiError(
            res,
            503,
            'MIGRATION_REQUIRED',
            'Run supabase/migrations/014_m3_ai_extraction_and_review.sql in Supabase SQL Editor to manage AI reviews.',
            req.correlationId,
          );
          return;
        }

        if (!reviewRow) {
          sendApiError(res, 404, 'NOT_FOUND', 'AI review item not found.', req.correlationId);
          return;
        }
        if (reviewRow.status !== 'pending_review') {
          sendApiError(
            res,
            409,
            'ALREADY_REVIEWED',
            `AI review item #${reviewId} is already ${String(reviewRow.status)}.`,
            req.correlationId,
          );
          return;
        }

        const title =
          typeof req.body?.title === 'string' && req.body.title.trim()
            ? req.body.title.trim()
            : String(reviewRow.extracted_title);
        const status =
          typeof req.body?.status === 'string' && req.body.status.trim()
            ? req.body.status.trim()
            : String(reviewRow.extracted_status);
        const dataJson =
          req.body?.dataJson && typeof req.body.dataJson === 'object' && !Array.isArray(req.body.dataJson)
            ? (req.body.dataJson as Record<string, unknown>)
            : ((reviewRow.extracted_data_json ?? {}) as Record<string, unknown>);
        const reviewNote =
          typeof req.body?.reviewNote === 'string' && req.body.reviewNote.trim()
            ? req.body.reviewNote.trim().slice(0, 500)
            : null;
        const moduleKey = String(reviewRow.target_module_key);

        const ruleFailure = await validateRecordCreateRules({
          supabase,
          orgId,
          permissions: req.tenant!.permissions,
          moduleKey,
          title,
          status,
          dataJson,
        });
        if (ruleFailure) {
          sendApiError(res, ruleFailure.status, ruleFailure.code, ruleFailure.message, req.correlationId);
          return;
        }

        const { data: orgRow } = await supabase
          .from('organizations')
          .select('settings_json')
          .eq('id', orgId)
          .maybeSingle();
        const quotas = resolveTenantQuotas((orgRow?.settings_json ?? {}) as Record<string, unknown>);
        const { count: recordsCount } = await supabase
          .from('tenant_records')
          .select('id', { count: 'exact', head: true })
          .eq('organization_id', orgId)
          .is('deleted_at', null);

        if ((recordsCount ?? 0) >= quotas.maxRecords) {
          sendApiError(
            res,
            403,
            'QUOTA_EXCEEDED',
            `Record quota reached (${recordsCount}/${quotas.maxRecords}).`,
            req.correlationId,
          );
          return;
        }

        const { data: createdRecord, error: createErr } = await supabase.rpc('tx_create_tenant_record', {
          p_organization_id: orgId,
          p_module_key: moduleKey,
          p_title: title,
          p_status: status,
          p_data_json: {
            ...dataJson,
            _aiReviewId: reviewId,
            _aiSourceType: reviewRow.source_type,
          },
          p_created_by_uid: req.user!.uid,
          p_actor_user_id: req.internalUserId ?? null,
          p_actor_email: req.user!.email,
          p_correlation_id: req.correlationId ?? 'ai-approve',
          p_event_id: crypto.randomUUID(),
          p_extra_events: [],
          p_audit_metadata: {
            module_key: moduleKey,
            status,
            ai_review_id: reviewId,
            source_type: reviewRow.source_type,
          },
        });

        if (createErr || !createdRecord) {
          throw new Error(createErr?.message || 'Failed to persist approved AI record.');
        }

        const createdRecObj = createdRecord as Record<string, unknown>;
        const { data: updatedReview, error: updErr } = await supabase
          .from('ai_review_items')
          .update({
            status: 'approved',
            approved_record_id: Number(createdRecObj.id),
            reviewed_by_uid: req.user!.uid,
            reviewed_at: new Date().toISOString(),
            review_note: reviewNote,
            extracted_title: title,
            extracted_status: status,
            extracted_data_json: dataJson,
          })
          .eq('id', reviewId)
          .eq('organization_id', orgId)
          .select()
          .single();

        if (updErr || !updatedReview) {
          throw new Error('Failed to mark AI review item as approved.');
        }

        res.json({
          reviewItem: formatAiReviewItem(updatedReview as Record<string, unknown>),
          record: {
            id: Number(createdRecObj.id),
            organizationId: Number(createdRecObj.organization_id),
            moduleKey: String(createdRecObj.module_key),
            title: String(createdRecObj.title),
            status: String(createdRecObj.status),
            version: Number(createdRecObj.version ?? 1),
            dataJson: (createdRecObj.data_json ?? {}) as Record<string, unknown>,
            createdByUid: String(createdRecObj.created_by_uid),
            createdAt: String(createdRecObj.created_at),
            updatedAt: String(createdRecObj.updated_at),
          },
          correlation_id: req.correlationId,
        });
      } catch (error) {
        console.error('Failed to approve AI review item:', error);
        sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to approve AI review item.', req.correlationId);
      }
    },
  );

  tenantRouter.post(
    '/ai/reviews/:reviewId/reject',
    requirePermission('records.write'),
    async (req: AuthRequest, res) => {
      try {
        const supabase = getSupabaseAdmin();
        const orgId = req.tenant!.organizationId;
        const reviewId = Number(req.params.reviewId);
        if (!Number.isInteger(reviewId) || reviewId <= 0) {
          sendApiError(res, 400, 'VALIDATION_ERROR', 'Valid review ID is required.', req.correlationId);
          return;
        }

        const { data: reviewRow, error: lookupErr } = await supabase
          .from('ai_review_items')
          .select('*')
          .eq('id', reviewId)
          .eq('organization_id', orgId)
          .maybeSingle();

        if (lookupErr && isMissingMigrationTableError(lookupErr)) {
          sendApiError(
            res,
            503,
            'MIGRATION_REQUIRED',
            'Run supabase/migrations/014_m3_ai_extraction_and_review.sql in Supabase SQL Editor to manage AI reviews.',
            req.correlationId,
          );
          return;
        }

        if (!reviewRow) {
          sendApiError(res, 404, 'NOT_FOUND', 'AI review item not found.', req.correlationId);
          return;
        }
        if (reviewRow.status !== 'pending_review') {
          sendApiError(
            res,
            409,
            'ALREADY_REVIEWED',
            `AI review item #${reviewId} is already ${String(reviewRow.status)}.`,
            req.correlationId,
          );
          return;
        }

        const reviewNote =
          typeof req.body?.reviewNote === 'string' && req.body.reviewNote.trim()
            ? req.body.reviewNote.trim().slice(0, 500)
            : null;

        const { data: updated, error } = await supabase
          .from('ai_review_items')
          .update({
            status: 'rejected',
            reviewed_by_uid: req.user!.uid,
            reviewed_at: new Date().toISOString(),
            review_note: reviewNote,
          })
          .eq('id', reviewId)
          .eq('organization_id', orgId)
          .select()
          .single();

        if (error || !updated) throw new Error('Failed to reject AI review item.');

        await recordAuditEvent({
          organizationId: orgId,
          actorUserId: req.internalUserId,
          actorEmail: req.user!.email,
          action: 'AI_REVIEW_REJECTED',
          resourceType: 'ai_review_item',
          resourceId: String(reviewId),
          correlationId: req.correlationId ?? 'ai-reject',
          metadata: { source_type: reviewRow.source_type, review_note: reviewNote },
        });

        res.json({
          reviewItem: formatAiReviewItem(updated as Record<string, unknown>),
          correlation_id: req.correlationId,
        });
      } catch (error) {
        console.error('Failed to reject AI review item:', error);
        sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to reject AI review item.', req.correlationId);
      }
    },
  );
}
