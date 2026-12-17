import crypto from 'node:crypto';
import type { Router } from 'express';
import { getSupabaseAdmin } from '../lib/supabase-admin.ts';
import { sendApiError, type AuthRequest } from '../middleware/auth.ts';
import { requirePermission } from './tenancy.ts';
import { isMissingMigrationTableError } from './db-errors.ts';
import { recordAuditEvent } from './audit.ts';
import { hashCredentialOrToken } from './security.ts';
import { resolveTenantQuotas } from '../apps/variations/registry.ts';
import {
  validateRecordCreateRules,
  validateRecordDeleteRules,
  validateRecordUpdateRules,
} from './record-validation.ts';

function normalizePairingCode(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

function generatePairingCode(): { formatted: string; normalized: string } {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let chars = '';
  for (let i = 0; i < 8; i += 1) {
    chars += alphabet[bytes[i] % alphabet.length];
  }
  return {
    formatted: `${chars.slice(0, 4)}-${chars.slice(4)}`,
    normalized: chars,
  };
}

function formatDeviceRow(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    organizationId: Number(row.organization_id),
    userId: Number(row.user_id),
    deviceId: String(row.device_id),
    deviceName: String(row.device_name),
    platform: String(row.platform) as 'web' | 'mobile' | 'desktop',
    status: String(row.status) as 'pending' | 'paired' | 'revoked',
    pairingExpiresAt: row.pairing_expires_at ? String(row.pairing_expires_at) : null,
    capabilitiesJson: (row.capabilities_json ?? {}) as Record<string, unknown>,
    lastSeenAt: row.last_seen_at ? String(row.last_seen_at) : null,
    createdAt: String(row.created_at),
  };
}

function formatConflictRow(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    organizationId: Number(row.organization_id),
    recordId: Number(row.record_id),
    deviceId: String(row.device_id),
    baseVersion: Number(row.base_version),
    serverVersion: Number(row.server_version),
    clientPayloadJson: (row.client_payload_json ?? {}) as Record<string, unknown>,
    serverPayloadJson: (row.server_payload_json ?? {}) as Record<string, unknown>,
    status: String(row.status) as 'open' | 'resolved_local' | 'resolved_server' | 'merged' | 'dismissed',
    resolvedByUid: row.resolved_by_uid ? String(row.resolved_by_uid) : null,
    resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
    createdAt: String(row.created_at),
  };
}

function formatRecordRow(r: Record<string, unknown>) {
  return {
    id: Number(r.id),
    organizationId: Number(r.organization_id),
    moduleKey: String(r.module_key),
    title: String(r.title),
    status: String(r.status),
    version: Number(r.version ?? 1),
    dataJson: (r.data_json ?? {}) as Record<string, unknown>,
    createdByUid: String(r.created_by_uid),
    deletedAt: r.deleted_at ? String(r.deleted_at) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function defaultInitialStatus(moduleKey: string): string {
  if (moduleKey === 'variation.leadflow') return 'new';
  if (moduleKey === 'variation.hrflow') return 'submitted';
  if (moduleKey === 'variation.artcraft') return 'concept';
  return 'open';
}

export function registerSyncAndDeviceRoutes(tenantRouter: Router): void {
  // ── Multi-Device Pairing Registry ───────────────────────────────────────────
  tenantRouter.get('/devices', requirePermission('records.read'), async (req: AuthRequest, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const orgId = req.tenant!.organizationId;
      const isAdmin =
        req.tenant!.permissions.includes('members.manage') ||
        req.tenant!.permissions.includes('orgs.manage');

      let query = supabase
        .from('paired_devices')
        .select('*')
        .eq('organization_id', orgId)
        .order('id', { ascending: false })
        .limit(100);

      if (!isAdmin && req.internalUserId) {
        query = query.eq('user_id', req.internalUserId);
      }

      const { data: rows, error } = await query;
      if (error) {
        if (isMissingMigrationTableError(error)) {
          res.json({ devices: [], migrationRequired: true, correlation_id: req.correlationId });
          return;
        }
        throw new Error(error.message || 'Failed to query paired devices.');
      }

      res.json({
        devices: (rows ?? []).map((r) => formatDeviceRow(r as Record<string, unknown>)),
        migrationRequired: false,
        correlation_id: req.correlationId,
      });
    } catch (error) {
      console.error('Failed to list paired devices:', error);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list paired devices.', req.correlationId);
    }
  });

  tenantRouter.post('/devices/pair-code', requirePermission('records.read'), async (req: AuthRequest, res) => {
    if (req.apiKeyAuth || !req.internalUserId) {
      sendApiError(
        res,
        403,
        'API_KEY_USER_ROUTE_UNSUPPORTED',
        'Generating device pairing codes requires an authenticated user session.',
        req.correlationId,
      );
      return;
    }

    try {
      const supabase = getSupabaseAdmin();
      const orgId = req.tenant!.organizationId;
      const rawPlatform = typeof req.body?.platform === 'string' ? req.body.platform.trim().toLowerCase() : 'mobile';
      const platform: 'web' | 'mobile' | 'desktop' =
        rawPlatform === 'web' || rawPlatform === 'desktop' ? rawPlatform : 'mobile';
      const deviceName =
        typeof req.body?.deviceName === 'string' && req.body.deviceName.trim()
          ? req.body.deviceName.trim().slice(0, 80)
          : `${platform.charAt(0).toUpperCase() + platform.slice(1)} Companion`;
      const capabilities =
        req.body?.capabilities && typeof req.body.capabilities === 'object'
          ? (req.body.capabilities as Record<string, unknown>)
          : {};

      const { formatted, normalized } = generatePairingCode();
      const codeHash = hashCredentialOrToken(normalized);
      const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
      const pendingDeviceId = `pending-${crypto.randomUUID()}`;

      const { data: created, error } = await supabase
        .from('paired_devices')
        .insert({
          organization_id: orgId,
          user_id: req.internalUserId,
          device_id: pendingDeviceId,
          device_name: deviceName,
          platform,
          status: 'pending',
          pairing_code_hash: codeHash,
          pairing_expires_at: expiresAt,
          capabilities_json: capabilities,
        })
        .select()
        .single();

      if (error || !created) {
        if (isMissingMigrationTableError(error)) {
          sendApiError(
            res,
            503,
            'MIGRATION_REQUIRED',
            'Run supabase/migrations/013_m2_devices_sync_and_conflicts.sql in Supabase SQL Editor to enable multi-device pairing.',
            req.correlationId,
          );
          return;
        }
        throw new Error(error?.message || 'Failed to create pairing code.');
      }

      await recordAuditEvent({
        organizationId: orgId,
        actorUserId: req.internalUserId,
        actorEmail: req.user!.email,
        action: 'DEVICE_PAIRING_INITIATED',
        resourceType: 'paired_device',
        resourceId: String(created.id),
        correlationId: req.correlationId ?? 'req',
        metadata: { platform, device_name: deviceName },
      });

      res.status(201).json({
        pairingCode: formatted,
        expiresAt,
        device: formatDeviceRow(created as Record<string, unknown>),
        correlation_id: req.correlationId,
      });
    } catch (error) {
      console.error('Failed to generate pairing code:', error);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to generate device pairing code.', req.correlationId);
    }
  });

  tenantRouter.post('/devices/claim', requirePermission('records.read'), async (req: AuthRequest, res) => {
    if (req.apiKeyAuth || !req.internalUserId) {
      sendApiError(
        res,
        403,
        'API_KEY_USER_ROUTE_UNSUPPORTED',
        'Claiming a pairing code requires an authenticated user session.',
        req.correlationId,
      );
      return;
    }

    try {
      const supabase = getSupabaseAdmin();
      const orgId = req.tenant!.organizationId;
      const rawCode = typeof req.body?.pairingCode === 'string' ? req.body.pairingCode : '';
      const normalizedCode = normalizePairingCode(rawCode);
      const deviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId.trim().slice(0, 120) : '';
      const rawPlatform = typeof req.body?.platform === 'string' ? req.body.platform.trim().toLowerCase() : '';
      const platform: 'web' | 'mobile' | 'desktop' | undefined =
        rawPlatform === 'web' || rawPlatform === 'mobile' || rawPlatform === 'desktop'
          ? rawPlatform
          : undefined;
      const deviceName =
        typeof req.body?.deviceName === 'string' && req.body.deviceName.trim()
          ? req.body.deviceName.trim().slice(0, 80)
          : undefined;
      const capabilities =
        req.body?.capabilities && typeof req.body.capabilities === 'object'
          ? (req.body.capabilities as Record<string, unknown>)
          : undefined;

      if (normalizedCode.length < 6) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'A valid pairing code is required.', req.correlationId);
        return;
      }
      if (!deviceId || deviceId.startsWith('pending-')) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'A valid non-pending deviceId is required.', req.correlationId);
        return;
      }

      const codeHash = hashCredentialOrToken(normalizedCode);
      const { data: pendingRow, error: pendingErr } = await supabase
        .from('paired_devices')
        .select('*')
        .eq('organization_id', orgId)
        .eq('user_id', req.internalUserId)
        .eq('pairing_code_hash', codeHash)
        .eq('status', 'pending')
        .maybeSingle();

      if (pendingErr && isMissingMigrationTableError(pendingErr)) {
        sendApiError(
          res,
          503,
          'MIGRATION_REQUIRED',
          'Run supabase/migrations/013_m2_devices_sync_and_conflicts.sql in Supabase SQL Editor to enable multi-device pairing.',
          req.correlationId,
        );
        return;
      }

      if (!pendingRow) {
        sendApiError(res, 404, 'PAIRING_CODE_INVALID', 'Pairing code is invalid or already used.', req.correlationId);
        return;
      }

      const expiresMs = pendingRow.pairing_expires_at ? Date.parse(String(pendingRow.pairing_expires_at)) : 0;
      if (!expiresMs || expiresMs <= Date.now()) {
        sendApiError(res, 410, 'PAIRING_CODE_EXPIRED', 'Pairing code has expired. Generate a new code.', req.correlationId);
        return;
      }

      // If this physical deviceId was already registered previously for this org, replace cleanly
      const { data: existingDevice } = await supabase
        .from('paired_devices')
        .select('*')
        .eq('organization_id', orgId)
        .eq('device_id', deviceId)
        .maybeSingle();

      const nowIso = new Date().toISOString();
      let pairedRow: Record<string, unknown> | null = null;

      if (existingDevice && Number(existingDevice.id) !== Number(pendingRow.id)) {
        const { data: updatedExisting, error: updErr } = await supabase
          .from('paired_devices')
          .update({
            user_id: req.internalUserId,
            device_name: deviceName ?? String(pendingRow.device_name),
            platform: platform ?? String(pendingRow.platform),
            status: 'paired',
            pairing_code_hash: null,
            pairing_expires_at: null,
            capabilities_json: capabilities ?? (pendingRow.capabilities_json as Record<string, unknown>) ?? {},
            last_seen_at: nowIso,
          })
          .eq('id', existingDevice.id)
          .eq('organization_id', orgId)
          .select()
          .single();
        if (updErr || !updatedExisting) throw new Error('Failed to claim device pairing.');
        await supabase.from('paired_devices').delete().eq('id', pendingRow.id).eq('organization_id', orgId);
        pairedRow = updatedExisting as Record<string, unknown>;
      } else {
        const { data: updatedPending, error: updErr } = await supabase
          .from('paired_devices')
          .update({
            device_id: deviceId,
            device_name: deviceName ?? String(pendingRow.device_name),
            platform: platform ?? String(pendingRow.platform),
            status: 'paired',
            pairing_code_hash: null,
            pairing_expires_at: null,
            capabilities_json: capabilities ?? (pendingRow.capabilities_json as Record<string, unknown>) ?? {},
            last_seen_at: nowIso,
          })
          .eq('id', pendingRow.id)
          .eq('organization_id', orgId)
          .select()
          .single();
        if (updErr || !updatedPending) throw new Error('Failed to finalize device pairing.');
        pairedRow = updatedPending as Record<string, unknown>;
      }

      await recordAuditEvent({
        organizationId: orgId,
        actorUserId: req.internalUserId,
        actorEmail: req.user!.email,
        action: 'DEVICE_PAIRED',
        resourceType: 'paired_device',
        resourceId: deviceId,
        correlationId: req.correlationId ?? 'req',
        metadata: { platform: pairedRow.platform, device_name: pairedRow.device_name },
      });

      res.json({
        device: formatDeviceRow(pairedRow),
        correlation_id: req.correlationId,
      });
    } catch (error) {
      console.error('Failed to claim pairing code:', error);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to pair device.', req.correlationId);
    }
  });

  tenantRouter.post(
    '/devices/:deviceId/heartbeat',
    requirePermission('records.read'),
    async (req: AuthRequest, res) => {
      try {
        const supabase = getSupabaseAdmin();
        const orgId = req.tenant!.organizationId;
        const deviceId = String(req.params.deviceId ?? '').trim();
        if (!deviceId) {
          sendApiError(res, 400, 'VALIDATION_ERROR', 'deviceId is required.', req.correlationId);
          return;
        }

        const { data: existing, error: lookupErr } = await supabase
          .from('paired_devices')
          .select('*')
          .eq('organization_id', orgId)
          .eq('device_id', deviceId)
          .maybeSingle();

        if (lookupErr && isMissingMigrationTableError(lookupErr)) {
          sendApiError(
            res,
            503,
            'MIGRATION_REQUIRED',
            'Run supabase/migrations/013_m2_devices_sync_and_conflicts.sql in Supabase SQL Editor to enable device heartbeats.',
            req.correlationId,
          );
          return;
        }

        if (!existing) {
          sendApiError(res, 404, 'NOT_FOUND', 'Device is not registered in this organization.', req.correlationId);
          return;
        }

        const isAdmin =
          req.tenant!.permissions.includes('members.manage') ||
          req.tenant!.permissions.includes('orgs.manage');
        if (!isAdmin && req.internalUserId && Number(existing.user_id) !== req.internalUserId) {
          sendApiError(res, 403, 'FORBIDDEN', 'Cannot heartbeat another user device.', req.correlationId);
          return;
        }
        if (existing.status === 'revoked') {
          sendApiError(res, 403, 'DEVICE_REVOKED', 'This device pairing has been revoked.', req.correlationId);
          return;
        }

        const capabilities =
          req.body?.capabilities && typeof req.body.capabilities === 'object'
            ? (req.body.capabilities as Record<string, unknown>)
            : existing.capabilities_json;

        const { data: updated, error } = await supabase
          .from('paired_devices')
          .update({
            last_seen_at: new Date().toISOString(),
            capabilities_json: capabilities ?? {},
          })
          .eq('id', existing.id)
          .eq('organization_id', orgId)
          .select()
          .single();

        if (error || !updated) throw new Error('Device heartbeat update failed.');

        res.json({
          device: formatDeviceRow(updated as Record<string, unknown>),
          correlation_id: req.correlationId,
        });
      } catch (error) {
        console.error('Device heartbeat error:', error);
        sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to record device heartbeat.', req.correlationId);
      }
    },
  );

  tenantRouter.delete('/devices/:deviceId', requirePermission('records.read'), async (req: AuthRequest, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const orgId = req.tenant!.organizationId;
      const deviceId = String(req.params.deviceId ?? '').trim();

      const { data: existing, error: lookupErr } = await supabase
        .from('paired_devices')
        .select('*')
        .eq('organization_id', orgId)
        .eq('device_id', deviceId)
        .maybeSingle();

      if (lookupErr && isMissingMigrationTableError(lookupErr)) {
        sendApiError(
          res,
          503,
          'MIGRATION_REQUIRED',
          'Run supabase/migrations/013_m2_devices_sync_and_conflicts.sql in Supabase SQL Editor to manage paired devices.',
          req.correlationId,
        );
        return;
      }

      if (!existing) {
        sendApiError(res, 404, 'NOT_FOUND', 'Paired device not found.', req.correlationId);
        return;
      }

      const isAdmin =
        req.tenant!.permissions.includes('members.manage') ||
        req.tenant!.permissions.includes('orgs.manage');
      if (!isAdmin && req.internalUserId && Number(existing.user_id) !== req.internalUserId) {
        sendApiError(res, 403, 'FORBIDDEN', 'Missing permission to revoke another member device.', req.correlationId);
        return;
      }

      const { data: revoked, error } = await supabase
        .from('paired_devices')
        .update({ status: 'revoked', pairing_code_hash: null })
        .eq('id', existing.id)
        .eq('organization_id', orgId)
        .select()
        .single();

      if (error || !revoked) throw new Error('Device revoke failed.');

      await recordAuditEvent({
        organizationId: orgId,
        actorUserId: req.internalUserId,
        actorEmail: req.user!.email,
        action: 'DEVICE_REVOKED',
        resourceType: 'paired_device',
        resourceId: deviceId,
        correlationId: req.correlationId ?? 'req',
        metadata: { platform: revoked.platform, device_name: revoked.device_name },
      });

      res.json({
        revoked: true,
        device: formatDeviceRow(revoked as Record<string, unknown>),
        correlation_id: req.correlationId,
      });
    } catch (error) {
      console.error('Failed to revoke paired device:', error);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to revoke paired device.', req.correlationId);
    }
  });

  // ── Delta Synchronization & Conflict Resolution ─────────────────────────────
  tenantRouter.get('/sync/pull', requirePermission('records.read'), async (req: AuthRequest, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const orgId = req.tenant!.organizationId;
      const sinceRaw = typeof req.query.since === 'string' && req.query.since.trim() ? req.query.since.trim() : null;
      if (sinceRaw && Number.isNaN(Date.parse(sinceRaw))) {
        sendApiError(res, 400, 'VALIDATION_ERROR', '"since" must be a valid ISO-8601 timestamp.', req.correlationId);
        return;
      }

      const cursorRaw = typeof req.query.cursor === 'string' && req.query.cursor.trim() ? req.query.cursor.trim() : null;
      const cursorId = cursorRaw ? Number(cursorRaw) : null;
      if (cursorRaw && (!Number.isSafeInteger(cursorId) || (cursorId ?? 0) <= 0)) {
        sendApiError(res, 400, 'INVALID_CURSOR', 'Cursor must be a positive integer record ID.', req.correlationId);
        return;
      }

      const limitParam = Number(req.query.limit);
      const limit = Number.isInteger(limitParam) && limitParam > 0 ? Math.min(limitParam, 500) : 200;

      const hasEmployeesRead = req.tenant!.permissions.includes('employees.read');
      const hasLeadsRead = req.tenant!.permissions.includes('leads.read');
      const hasArtCraftRead = req.tenant!.permissions.includes('artcraft.read');

      let query = supabase
        .from('tenant_records')
        .select('*')
        .eq('organization_id', orgId)
        .order('id', { ascending: false })
        .limit(limit + 1);

      if (sinceRaw) {
        query = query.gte('updated_at', sinceRaw);
      } else {
        query = query.is('deleted_at', null);
      }
      if (cursorId !== null) {
        query = query.lt('id', cursorId);
      }
      if (!hasEmployeesRead) {
        query = query.neq('module_key', 'variation.hrflow');
      }
      if (!hasLeadsRead) {
        query = query.neq('module_key', 'variation.leadflow');
      }
      if (!hasArtCraftRead) {
        query = query.neq('module_key', 'variation.artcraft');
      }

      const [recRes, modRes, confRes] = await Promise.all([
        query,
        supabase.from('tenant_modules').select('*').eq('organization_id', orgId),
        supabase
          .from('sync_conflicts')
          .select('id', { count: 'exact', head: true })
          .eq('organization_id', orgId)
          .eq('status', 'open'),
      ]);

      if (recRes.error) throw new Error(recRes.error.message || 'Delta sync query failed.');

      const filteredRows = (recRes.data ?? []).filter(
        (r) =>
          (hasEmployeesRead || String(r.module_key) !== 'variation.hrflow') &&
          (hasLeadsRead || String(r.module_key) !== 'variation.leadflow') &&
          (hasArtCraftRead || String(r.module_key) !== 'variation.artcraft'),
      );

      const hasMore = filteredRows.length > limit;
      const page = hasMore ? filteredRows.slice(0, limit) : filteredRows;
      const nextCursor = hasMore && page.length > 0 ? String(page[page.length - 1].id) : null;

      res.json({
        serverTime: new Date().toISOString(),
        records: page.map((r) => formatRecordRow(r as Record<string, unknown>)),
        modules: (modRes.data ?? []).map((m) => ({
          id: Number(m.id),
          organizationId: Number(m.organization_id),
          moduleKey: String(m.module_key),
          enabled: Boolean(m.enabled),
          configJson: (m.config_json ?? {}) as Record<string, unknown>,
          updatedAt: String(m.updated_at),
        })),
        openConflictsCount: confRes.count ?? 0,
        pagination: {
          limit,
          cursor: cursorId !== null ? String(cursorId) : null,
          nextCursor,
          hasMore,
        },
        correlation_id: req.correlationId,
      });
    } catch (error) {
      console.error('Failed to pull sync delta:', error);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to pull tenant sync delta.', req.correlationId);
    }
  });

  tenantRouter.post('/sync/push', requirePermission('records.write'), async (req: AuthRequest, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const orgId = req.tenant!.organizationId;
      const deviceId =
        typeof req.body?.deviceId === 'string' && req.body.deviceId.trim()
          ? req.body.deviceId.trim().slice(0, 120)
          : 'web-browser';
      const mutations = Array.isArray(req.body?.mutations) ? (req.body.mutations as Record<string, unknown>[]) : null;

      if (!mutations || mutations.length === 0) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Provide a non-empty "mutations" array.', req.correlationId);
        return;
      }
      if (mutations.length > 100) {
        sendApiError(res, 400, 'VALIDATION_ERROR', 'Maximum 100 mutations per sync push batch.', req.correlationId);
        return;
      }

      // Block revoked devices from pushing offline mutations
      const { data: deviceRow } = await supabase
        .from('paired_devices')
        .select('id, status')
        .eq('organization_id', orgId)
        .eq('device_id', deviceId)
        .maybeSingle();

      if (deviceRow && deviceRow.status === 'revoked') {
        sendApiError(
          res,
          403,
          'DEVICE_REVOKED',
          'This device has been revoked and cannot push offline changes.',
          req.correlationId,
        );
        return;
      }

      if (deviceRow && deviceRow.status === 'paired') {
        await supabase
          .from('paired_devices')
          .update({ last_seen_at: new Date().toISOString() })
          .eq('id', deviceRow.id)
          .eq('organization_id', orgId)
          .then(() => undefined, () => undefined);
      }

      const applied: { clientMutationId: string; operation: string; record?: unknown; deletedId?: number; replayed?: boolean }[] = [];
      const conflicts: ReturnType<typeof formatConflictRow>[] = [];
      const errors: { clientMutationId: string; status: number; code: string; message: string }[] = [];

      const { data: orgRow } = await supabase
        .from('organizations')
        .select('settings_json')
        .eq('id', orgId)
        .maybeSingle();
      const quotas = resolveTenantQuotas((orgRow?.settings_json ?? {}) as Record<string, unknown>);

      for (const mut of mutations) {
        const clientMutationId =
          typeof mut?.clientMutationId === 'string' && mut.clientMutationId.trim()
            ? mut.clientMutationId.trim().slice(0, 120)
            : crypto.randomUUID();
        const op = typeof mut?.operation === 'string' ? mut.operation.trim().toLowerCase() : '';
        const idemKey = `sync:${deviceId}:${clientMutationId}`;

        const { data: idemHit } = await supabase
          .from('idempotency_keys')
          .select('response_body_json, expires_at')
          .eq('organization_id', orgId)
          .eq('idempotency_key', idemKey)
          .gt('expires_at', new Date().toISOString())
          .maybeSingle();

        if (idemHit?.response_body_json) {
          const cached = idemHit.response_body_json as { record?: unknown; deletedId?: number };
          applied.push({
            clientMutationId,
            operation: op,
            record: cached.record,
            deletedId: cached.deletedId,
            replayed: true,
          });
          continue;
        }

        if (op === 'create') {
          const moduleKey =
            typeof mut.moduleKey === 'string' && mut.moduleKey.trim() ? mut.moduleKey.trim() : 'core.records';
          const title = typeof mut.title === 'string' ? mut.title.trim() : '';
          const status =
            typeof mut.status === 'string' && mut.status.trim()
              ? mut.status.trim()
              : defaultInitialStatus(moduleKey);
          const dataJson =
            mut.dataJson && typeof mut.dataJson === 'object' && !Array.isArray(mut.dataJson)
              ? (mut.dataJson as Record<string, unknown>)
              : {};

          const failure = await validateRecordCreateRules({
            supabase,
            orgId,
            permissions: req.tenant!.permissions,
            moduleKey,
            title,
            status,
            dataJson,
          });
          if (failure) {
            errors.push({ clientMutationId, ...failure });
            continue;
          }

          const { count: recordsCount } = await supabase
            .from('tenant_records')
            .select('id', { count: 'exact', head: true })
            .eq('organization_id', orgId)
            .is('deleted_at', null);

          if ((recordsCount ?? 0) >= quotas.maxRecords) {
            errors.push({
              clientMutationId,
              status: 403,
              code: 'QUOTA_EXCEEDED',
              message: `Record quota reached (${recordsCount}/${quotas.maxRecords}).`,
            });
            continue;
          }

          const { data: created, error: createErr } = await supabase.rpc('tx_create_tenant_record', {
            p_organization_id: orgId,
            p_module_key: moduleKey,
            p_title: title,
            p_status: status,
            p_data_json: dataJson,
            p_created_by_uid: req.user!.uid,
            p_actor_user_id: req.internalUserId ?? null,
            p_actor_email: req.user!.email,
            p_correlation_id: req.correlationId ?? 'sync',
            p_event_id: crypto.randomUUID(),
            p_extra_events: [],
            p_audit_metadata: {
              module_key: moduleKey,
              status,
              sync_device_id: deviceId,
              client_mutation_id: clientMutationId,
            },
          });

          if (createErr || !created) {
            errors.push({
              clientMutationId,
              status: 500,
              code: 'SYNC_CREATE_FAILED',
              message: createErr?.message || 'Failed to persist synced create mutation.',
            });
            continue;
          }

          const createdRow = formatRecordRow(created as Record<string, unknown>);
          await supabase
            .from('idempotency_keys')
            .upsert(
              {
                organization_id: orgId,
                idempotency_key: idemKey,
                request_hash: hashCredentialOrToken(JSON.stringify(mut)),
                response_status: 201,
                response_body_json: { record: createdRow },
                expires_at: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
              },
              { onConflict: 'organization_id,idempotency_key' },
            )
            .then(() => undefined, () => undefined);

          applied.push({ clientMutationId, operation: 'create', record: createdRow });
          continue;
        }

        if (op === 'update') {
          const recordId = Number(mut.recordId);
          if (!Number.isInteger(recordId) || recordId <= 0) {
            errors.push({
              clientMutationId,
              status: 400,
              code: 'VALIDATION_ERROR',
              message: 'Valid recordId is required for update mutation.',
            });
            continue;
          }

          const { data: previous } = await supabase
            .from('tenant_records')
            .select('*')
            .eq('id', recordId)
            .eq('organization_id', orgId)
            .maybeSingle();

          if (!previous || previous.deleted_at) {
            errors.push({
              clientMutationId,
              status: 404,
              code: 'NOT_FOUND',
              message: `Record #${recordId} not found or deleted on server.`,
            });
            continue;
          }

          const title = typeof mut.title === 'string' && mut.title.trim() ? mut.title.trim() : undefined;
          const status = typeof mut.status === 'string' && mut.status.trim() ? mut.status.trim() : undefined;
          const hasDataJson =
            mut.dataJson !== undefined && mut.dataJson !== null && typeof mut.dataJson === 'object' && !Array.isArray(mut.dataJson);
          const nextData = hasDataJson
            ? (mut.dataJson as Record<string, unknown>)
            : ((previous.data_json ?? {}) as Record<string, unknown>);

          const failure = await validateRecordUpdateRules({
            supabase,
            orgId,
            permissions: req.tenant!.permissions,
            previous: {
              module_key: String(previous.module_key),
              status: String(previous.status),
              data_json: (previous.data_json ?? {}) as Record<string, unknown>,
            },
            nextStatus: status,
            nextDataJson: nextData,
          });
          if (failure) {
            errors.push({ clientMutationId, ...failure });
            continue;
          }

          const expectedVersion =
            mut.expectedVersion !== undefined && mut.expectedVersion !== null
              ? Number(mut.expectedVersion)
              : null;
          const currentVersion = Number(previous.version ?? 1);

          const recordConflict = async (serverVersion: number, serverRec: Record<string, unknown>) => {
            const { data: conflictRow } = await supabase
              .from('sync_conflicts')
              .insert({
                organization_id: orgId,
                record_id: recordId,
                device_id: deviceId,
                base_version: expectedVersion ?? currentVersion,
                server_version: serverVersion,
                client_payload_json: {
                  clientMutationId,
                  operation: 'update',
                  title: title ?? previous.title,
                  status: status ?? previous.status,
                  dataJson: nextData,
                },
                server_payload_json: formatRecordRow(serverRec),
                status: 'open',
              })
              .select()
              .single();

            if (conflictRow) {
              conflicts.push(formatConflictRow(conflictRow as Record<string, unknown>));
            }
          };

          if (expectedVersion !== null && currentVersion !== expectedVersion) {
            await recordConflict(currentVersion, previous as Record<string, unknown>);
            continue;
          }

          const { data: updated, error: updErr } = await supabase.rpc('tx_update_tenant_record', {
            p_organization_id: orgId,
            p_record_id: recordId,
            p_title: title ?? null,
            p_status: status ?? null,
            p_has_data_json: hasDataJson,
            p_data_json: hasDataJson ? nextData : {},
            p_actor_user_id: req.internalUserId ?? null,
            p_actor_email: req.user!.email,
            p_correlation_id: req.correlationId ?? 'sync',
            p_events: [],
            p_audit_metadata: {
              sync_device_id: deviceId,
              client_mutation_id: clientMutationId,
              status,
            },
            p_expected_version: expectedVersion,
          });

          if (updErr) {
            const vcMatch = /VERSION_CONFLICT:(\d+)/i.exec(updErr.message);
            if (vcMatch) {
              const { data: fresh } = await supabase
                .from('tenant_records')
                .select('*')
                .eq('id', recordId)
                .eq('organization_id', orgId)
                .maybeSingle();
              await recordConflict(
                Number(vcMatch[1]),
                (fresh ?? previous) as Record<string, unknown>,
              );
              continue;
            }
            errors.push({
              clientMutationId,
              status: 500,
              code: 'SYNC_UPDATE_FAILED',
              message: updErr.message || 'Failed to persist synced update mutation.',
            });
            continue;
          }

          const updatedRow = formatRecordRow(updated as Record<string, unknown>);
          await supabase
            .from('idempotency_keys')
            .upsert(
              {
                organization_id: orgId,
                idempotency_key: idemKey,
                request_hash: hashCredentialOrToken(JSON.stringify(mut)),
                response_status: 200,
                response_body_json: { record: updatedRow },
                expires_at: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
              },
              { onConflict: 'organization_id,idempotency_key' },
            )
            .then(() => undefined, () => undefined);

          applied.push({ clientMutationId, operation: 'update', record: updatedRow });
          continue;
        }

        if (op === 'delete') {
          const recordId = Number(mut.recordId);
          if (!Number.isInteger(recordId) || recordId <= 0) {
            errors.push({
              clientMutationId,
              status: 400,
              code: 'VALIDATION_ERROR',
              message: 'Valid recordId is required for delete mutation.',
            });
            continue;
          }

          const { data: previous } = await supabase
            .from('tenant_records')
            .select('*')
            .eq('id', recordId)
            .eq('organization_id', orgId)
            .maybeSingle();

          if (!previous || previous.deleted_at) {
            errors.push({
              clientMutationId,
              status: 404,
              code: 'NOT_FOUND',
              message: `Record #${recordId} not found or already deleted.`,
            });
            continue;
          }

          const delFailure = validateRecordDeleteRules(
            req.tenant!.permissions,
            String(previous.module_key),
          );
          if (delFailure) {
            errors.push({ clientMutationId, ...delFailure });
            continue;
          }

          const expectedVersion =
            mut.expectedVersion !== undefined && mut.expectedVersion !== null
              ? Number(mut.expectedVersion)
              : null;
          const currentVersion = Number(previous.version ?? 1);
          if (expectedVersion !== null && currentVersion !== expectedVersion) {
            const { data: conflictRow } = await supabase
              .from('sync_conflicts')
              .insert({
                organization_id: orgId,
                record_id: recordId,
                device_id: deviceId,
                base_version: expectedVersion,
                server_version: currentVersion,
                client_payload_json: {
                  clientMutationId,
                  operation: 'delete',
                  title: previous.title,
                  status: previous.status,
                  dataJson: previous.data_json ?? {},
                },
                server_payload_json: formatRecordRow(previous as Record<string, unknown>),
                status: 'open',
              })
              .select()
              .single();
            if (conflictRow) {
              conflicts.push(formatConflictRow(conflictRow as Record<string, unknown>));
            }
            continue;
          }

          const { error: delErr } = await supabase.rpc('tx_delete_tenant_record', {
            p_organization_id: orgId,
            p_record_id: recordId,
            p_actor_user_id: req.internalUserId ?? null,
            p_actor_email: req.user!.email,
            p_correlation_id: req.correlationId ?? 'sync',
            p_event_id: crypto.randomUUID(),
          });

          if (delErr) {
            errors.push({
              clientMutationId,
              status: 500,
              code: 'SYNC_DELETE_FAILED',
              message: delErr.message || 'Failed to delete synced record.',
            });
            continue;
          }

          await supabase
            .from('idempotency_keys')
            .upsert(
              {
                organization_id: orgId,
                idempotency_key: idemKey,
                request_hash: hashCredentialOrToken(JSON.stringify(mut)),
                response_status: 200,
                response_body_json: { deletedId: recordId },
                expires_at: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
              },
              { onConflict: 'organization_id,idempotency_key' },
            )
            .then(() => undefined, () => undefined);

          applied.push({ clientMutationId, operation: 'delete', deletedId: recordId });
          continue;
        }

        errors.push({
          clientMutationId,
          status: 400,
          code: 'VALIDATION_ERROR',
          message: `Unsupported sync operation "${op}". Expected create, update, or delete.`,
        });
      }

      res.json({
        applied,
        conflicts,
        errors,
        serverTime: new Date().toISOString(),
        correlation_id: req.correlationId,
      });
    } catch (error) {
      console.error('Failed to process sync push:', error);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to synchronize offline mutations.', req.correlationId);
    }
  });

  tenantRouter.get('/sync/conflicts', requirePermission('records.read'), async (req: AuthRequest, res) => {
    try {
      const supabase = getSupabaseAdmin();
      const orgId = req.tenant!.organizationId;
      const statusParam = typeof req.query.status === 'string' ? req.query.status.trim() : 'open';

      let query = supabase
        .from('sync_conflicts')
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
          res.json({ conflicts: [], migrationRequired: true, correlation_id: req.correlationId });
          return;
        }
        throw new Error(error.message || 'Failed to fetch sync conflicts.');
      }

      const hasEmployeesRead = req.tenant!.permissions.includes('employees.read');
      const hasLeadsRead = req.tenant!.permissions.includes('leads.read');
      const hasArtCraftRead = req.tenant!.permissions.includes('artcraft.read');
      const filtered = (rows ?? []).filter((row) => {
        const srv = (row.server_payload_json ?? {}) as Record<string, unknown>;
        const modKey = String(srv.moduleKey ?? '');
        if (modKey === 'variation.hrflow' && !hasEmployeesRead) return false;
        if (modKey === 'variation.leadflow' && !hasLeadsRead) return false;
        if (modKey === 'variation.artcraft' && !hasArtCraftRead) return false;
        return true;
      });

      res.json({
        conflicts: filtered.map((r) => formatConflictRow(r as Record<string, unknown>)),
        migrationRequired: false,
        correlation_id: req.correlationId,
      });
    } catch (error) {
      console.error('Failed to list sync conflicts:', error);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list sync conflicts.', req.correlationId);
    }
  });

  tenantRouter.post(
    '/sync/conflicts/:conflictId/resolve',
    requirePermission('records.write'),
    async (req: AuthRequest, res) => {
      try {
        const supabase = getSupabaseAdmin();
        const orgId = req.tenant!.organizationId;
        const conflictId = Number(req.params.conflictId);
        if (!Number.isInteger(conflictId) || conflictId <= 0) {
          sendApiError(res, 400, 'VALIDATION_ERROR', 'Valid conflict ID is required.', req.correlationId);
          return;
        }

        const resolution = typeof req.body?.resolution === 'string' ? req.body.resolution.trim().toLowerCase() : '';
        if (!['local', 'server', 'merge'].includes(resolution)) {
          sendApiError(
            res,
            400,
            'VALIDATION_ERROR',
            'Resolution must be "local", "server", or "merge".',
            req.correlationId,
          );
          return;
        }

        const { data: conflictRow, error: lookupErr } = await supabase
          .from('sync_conflicts')
          .select('*')
          .eq('id', conflictId)
          .eq('organization_id', orgId)
          .maybeSingle();

        if (lookupErr && isMissingMigrationTableError(lookupErr)) {
          sendApiError(
            res,
            503,
            'MIGRATION_REQUIRED',
            'Run supabase/migrations/013_m2_devices_sync_and_conflicts.sql in Supabase SQL Editor to resolve sync conflicts.',
            req.correlationId,
          );
          return;
        }

        if (!conflictRow) {
          sendApiError(res, 404, 'NOT_FOUND', 'Sync conflict not found in active organization.', req.correlationId);
          return;
        }
        if (conflictRow.status !== 'open') {
          sendApiError(res, 409, 'ALREADY_RESOLVED', 'Sync conflict has already been resolved.', req.correlationId);
          return;
        }

        const recordId = Number(conflictRow.record_id);
        const { data: currentRec } = await supabase
          .from('tenant_records')
          .select('*')
          .eq('id', recordId)
          .eq('organization_id', orgId)
          .maybeSingle();

        if (!currentRec || currentRec.deleted_at) {
          sendApiError(res, 404, 'NOT_FOUND', 'Target record no longer exists.', req.correlationId);
          return;
        }

        const clientPayload = (conflictRow.client_payload_json ?? {}) as Record<string, unknown>;
        const nowIso = new Date().toISOString();
        let nextConflictStatus: 'resolved_local' | 'resolved_server' | 'merged' = 'resolved_server';
        let resultingRecord = formatRecordRow(currentRec as Record<string, unknown>);

        if (resolution === 'server') {
          nextConflictStatus = 'resolved_server';
        } else if (resolution === 'local' && clientPayload.operation === 'delete') {
          const delErrRule = validateRecordDeleteRules(
            req.tenant!.permissions,
            String(currentRec.module_key),
          );
          if (delErrRule) {
            sendApiError(res, delErrRule.status, delErrRule.code, delErrRule.message, req.correlationId);
            return;
          }
          const { error: delErr } = await supabase.rpc('tx_delete_tenant_record', {
            p_organization_id: orgId,
            p_record_id: recordId,
            p_actor_user_id: req.internalUserId ?? null,
            p_actor_email: req.user!.email,
            p_correlation_id: req.correlationId ?? 'conflict',
            p_event_id: crypto.randomUUID(),
          });
          if (delErr) throw new Error(delErr.message || 'Failed to apply local delete resolution.');
          nextConflictStatus = 'resolved_local';
        } else {
          const isMerge = resolution === 'merge';
          const nextTitle = isMerge
            ? typeof req.body?.mergedTitle === 'string' && req.body.mergedTitle.trim()
              ? req.body.mergedTitle.trim()
              : String(clientPayload.title ?? currentRec.title)
            : String(clientPayload.title ?? currentRec.title);
          const nextStatus = isMerge
            ? typeof req.body?.mergedStatus === 'string' && req.body.mergedStatus.trim()
              ? req.body.mergedStatus.trim()
              : String(clientPayload.status ?? currentRec.status)
            : String(clientPayload.status ?? currentRec.status);
          const nextDataJson = isMerge
            ? req.body?.mergedDataJson && typeof req.body.mergedDataJson === 'object'
              ? (req.body.mergedDataJson as Record<string, unknown>)
              : {
                  ...((currentRec.data_json ?? {}) as Record<string, unknown>),
                  ...((clientPayload.dataJson ?? {}) as Record<string, unknown>),
                }
            : ((clientPayload.dataJson ?? currentRec.data_json ?? {}) as Record<string, unknown>);

          const failure = await validateRecordUpdateRules({
            supabase,
            orgId,
            permissions: req.tenant!.permissions,
            previous: {
              module_key: String(currentRec.module_key),
              status: String(currentRec.status),
              data_json: (currentRec.data_json ?? {}) as Record<string, unknown>,
            },
            nextStatus,
            nextDataJson,
          });
          if (failure) {
            sendApiError(res, failure.status, failure.code, failure.message, req.correlationId);
            return;
          }

          const { data: updatedRec, error: updErr } = await supabase.rpc('tx_update_tenant_record', {
            p_organization_id: orgId,
            p_record_id: recordId,
            p_title: nextTitle,
            p_status: nextStatus,
            p_has_data_json: true,
            p_data_json: nextDataJson,
            p_actor_user_id: req.internalUserId ?? null,
            p_actor_email: req.user!.email,
            p_correlation_id: req.correlationId ?? 'conflict',
            p_events: [],
            p_audit_metadata: {
              conflict_id: conflictId,
              conflict_resolution: resolution,
            },
            p_expected_version: null,
          });

          if (updErr || !updatedRec) throw new Error(updErr?.message || 'Conflict resolution update failed.');
          resultingRecord = formatRecordRow(updatedRec as Record<string, unknown>);
          nextConflictStatus = isMerge ? 'merged' : 'resolved_local';
        }

        const { data: resolvedRow, error: resErr } = await supabase
          .from('sync_conflicts')
          .update({
            status: nextConflictStatus,
            resolved_by_uid: req.user!.uid,
            resolved_at: nowIso,
          })
          .eq('id', conflictId)
          .eq('organization_id', orgId)
          .select()
          .single();

        if (resErr || !resolvedRow) throw new Error('Failed to mark conflict resolved.');

        await recordAuditEvent({
          organizationId: orgId,
          actorUserId: req.internalUserId,
          actorEmail: req.user!.email,
          action: 'SYNC_CONFLICT_RESOLVED',
          resourceType: 'sync_conflict',
          resourceId: String(conflictId),
          correlationId: req.correlationId ?? 'req',
          metadata: { record_id: recordId, resolution, status: nextConflictStatus },
        });

        res.json({
          conflict: formatConflictRow(resolvedRow as Record<string, unknown>),
          record: resultingRecord,
          correlation_id: req.correlationId,
        });
      } catch (error) {
        console.error('Failed to resolve sync conflict:', error);
        sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to resolve sync conflict.', req.correlationId);
      }
    },
  );
}
