import { authFetch } from '../../lib/supabase.ts';

export interface ApiErrorShape {
  code: string;
  message: string;
  correlation_id: string;
}

export class ForgeCoreApiError extends Error {
  readonly code: string;
  readonly correlationId: string;
  readonly status: number;

  constructor(status: number, payload: ApiErrorShape) {
    super(payload.message);
    this.status = status;
    this.code = payload.code;
    this.correlationId = payload.correlation_id;
  }
}

export interface MembershipSummary {
  membershipId: number;
  status: string;
  organizationId: number;
  organizationName: string;
  organizationSlug: string;
  appProfile: string;
  settingsJson: Record<string, unknown>;
  roles: string[];
  permissions: string[];
}

export interface MeResponse {
  user: {
    id: number;
    uid: string;
    email: string;
    displayName: string;
    createdAt: string;
  };
  memberships: MembershipSummary[];
  correlation_id: string;
}

export interface OrganizationMember {
  id: number;
  status: string;
  createdAt: string;
  userId: number;
  uid: string;
  email: string;
  displayName: string;
  roles: { id: number; key: string; name: string }[];
}

export interface RoleDefinition {
  id: number;
  organizationId: number | null;
  key: string;
  name: string;
  description: string;
  permissions: PermissionDefinition[];
}

export interface PermissionDefinition {
  id: number;
  key: string;
  scope: string;
  description: string;
}

export interface TenantModule {
  id: number;
  organizationId: number;
  moduleKey: string;
  enabled: boolean;
  configJson: Record<string, unknown>;
  updatedAt: string;
}

export interface TenantRecord {
  id: number;
  organizationId: number;
  moduleKey: string;
  title: string;
  status: string;
  version?: number;
  dataJson: Record<string, unknown>;
  createdByUid: string;
  deletedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PairedDevice {
  id: number;
  organizationId: number;
  userId: number;
  deviceId: string;
  deviceName: string;
  platform: 'web' | 'mobile' | 'desktop';
  status: 'pending' | 'paired' | 'revoked';
  pairingExpiresAt: string | null;
  capabilitiesJson: Record<string, unknown>;
  lastSeenAt: string | null;
  createdAt: string;
}

export interface SyncConflict {
  id: number;
  organizationId: number;
  recordId: number;
  deviceId: string;
  baseVersion: number;
  serverVersion: number;
  clientPayloadJson: Record<string, unknown>;
  serverPayloadJson: Record<string, unknown>;
  status: 'open' | 'resolved_local' | 'resolved_server' | 'merged' | 'dismissed';
  resolvedByUid: string | null;
  resolvedAt: string | null;
  createdAt: string;
}

export interface SyncMutation {
  clientMutationId: string;
  operation: 'create' | 'update' | 'delete';
  recordId?: number;
  moduleKey?: string;
  title?: string;
  status?: string;
  dataJson?: Record<string, unknown>;
  expectedVersion?: number;
}

export interface SyncPullResponse {
  serverTime: string;
  records: TenantRecord[];
  modules: TenantModule[];
  openConflictsCount: number;
  pagination?: CursorPagination;
  correlation_id: string;
}

export interface SyncPushResponse {
  applied: {
    clientMutationId: string;
    operation: string;
    record?: TenantRecord;
    deletedId?: number;
    replayed?: boolean;
  }[];
  conflicts: SyncConflict[];
  errors: { clientMutationId: string; status: number; code: string; message: string }[];
  serverTime: string;
  correlation_id: string;
}

export type AiSourceType = 'ocr_image' | 'ocr_document' | 'voice_audio' | 'text_note';

export interface AiReviewItem {
  id: number;
  organizationId: number;
  sourceType: AiSourceType;
  targetModuleKey: string;
  sourceFilename: string | null;
  sourceMimeType: string | null;
  rawTranscript: string;
  extractedTitle: string;
  extractedStatus: string;
  extractedDataJson: Record<string, unknown>;
  confidence: number;
  modelUsed: string;
  status: 'pending_review' | 'approved' | 'rejected';
  approvedRecordId: number | null;
  reviewedByUid: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  correlationId: string;
  createdByUid: string;
  createdAt: string;
}

export interface AuditLogEntry {
  id: number;
  organizationId: number;
  actorUserId: number | null;
  actorEmail: string;
  action: string;
  resourceType: string;
  resourceId: string;
  correlationId: string;
  metadataJson: Record<string, unknown>;
  createdAt: string;
}

export interface OutboxEventEntry {
  id: number;
  eventId: string;
  organizationId: number;
  eventType: string;
  version: string;
  correlationId: string;
  payloadJson: Record<string, unknown>;
  status: string;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  processedAt: string | null;
}

export interface CursorPagination {
  limit: number;
  cursor: string | null;
  nextCursor: string | null;
  hasMore: boolean;
}

export interface NotificationEntry {
  id: number;
  organizationId: number;
  channel: string;
  recipient: string;
  subject: string;
  body: string;
  status: string;
  correlationId: string;
  traceId?: string | null;
  createdAt: string;
}

export interface EmailDeliveryInfo {
  status: 'delivered' | 'queued' | 'failed';
  detail: string;
}

export interface EmailProviderInfo {
  provider?: 'smtp' | 'resend' | 'none';
  configured: boolean;
  usingSandboxSender: boolean;
  fromAddress: string;
  ignoredPublicFromDomain?: string | null;
}

export interface IntegrationEntry {
  id: number;
  organizationId: number;
  adapterKey: string;
  endpoint: string;
  status: string;
  attempts: number;
  lastOutcome: string;
  hasEncryptedSecret?: boolean;
  correlationId: string;
  createdAt: string;
}

export interface BackgroundJobEntry {
  id: string;
  organizationId: number;
  jobType: string;
  idempotencyKey: string;
  executionTarget?: 'any' | 'cloud' | 'local';
  targetDeviceId?: string | null;
  requiredCapabilities?: string[];
  status: string;
  attempts: number;
  maxAttempts: number;
  leaseOwner: string | null;
  lastError: string | null;
  scheduledAt: string;
  completedAt: string | null;
  createdAt: string;
}

export interface WorkerNodeEntry {
  workerId: string;
  hostname: string;
  pid: number;
  status: string;
  workerMode: 'cloud' | 'local' | string;
  deviceId: string | null;
  capabilities: Record<string, unknown>;
  stale: boolean;
  lastHeartbeatAt: string;
  jobsCompleted: number;
  jobsFailed: number;
  outboxCompleted: number;
  outboxFailed: number;
}

export interface NotificationPreferenceEntry {
  id: number;
  recipient: string;
  channel: 'in-app' | 'email';
  unsubscribed: boolean;
  updatedAt: string;
}

export interface TenantApiKey {
  id: number;
  organizationId: number;
  name: string;
  keyPrefix: string;
  permissions: string[];
  createdByUid: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface SecurityCheckResult {
  passed: boolean;
  checks: {
    id: string;
    name: string;
    passed: boolean;
    detail: string;
  }[];
  correlation_id: string;
}

export class ForgeCoreClient {
  private organizationId: number | null = null;

  setOrganizationId(orgId: number | null): void {
    this.organizationId = orgId;
  }

  private async request<T>(
    path: string,
    options: RequestInit = {},
    requireTenant = true,
  ): Promise<T> {
    const headers = new Headers(options.headers);
    if (requireTenant && this.organizationId) {
      headers.set('X-Organization-Id', String(this.organizationId));
    }

    const method = (options.method ?? 'GET').toUpperCase();
    const executeFetch = async () => {
      const response = await authFetch(`/api/v1${path}`, {
        ...options,
        headers,
      });
      const text = await response.text();
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
      } catch {
        parsed = null;
      }
      return { response, parsed };
    };

    let { response: res, parsed: data } = await executeFetch();

    const retryDelays = [600, 1400];
    for (const delayMs of retryDelays) {
      if (
        method === 'GET' &&
        !data &&
        (res.status === 403 || res.status === 502 || res.status === 503 || res.status === 504)
      ) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        ({ response: res, parsed: data } = await executeFetch());
      } else {
        break;
      }
    }

    if (!res.ok) {
      const apiErr = (data as { error?: ApiErrorShape } | null)?.error;
      const err: ApiErrorShape = apiErr ?? {
        code: !data ? (res.status === 403 ? 'PROXY_FORBIDDEN' : 'UPSTREAM_UNAVAILABLE') : 'HTTP_ERROR',
        message: !data
          ? res.status === 403
            ? 'Preview proxy denied the request (HTTP 403). Your browser preview session may have expired — reload the page or re-open the app preview URL.'
            : `Server is starting up or temporarily unavailable (HTTP ${res.status}). Please retry in a moment.`
          : `Request failed with status ${res.status}`,
        correlation_id: res.headers.get('X-Correlation-Id') ?? 'unknown',
      };
      throw new ForgeCoreApiError(res.status, err);
    }

    if (!data) {
      throw new ForgeCoreApiError(res.status, {
        code: 'INVALID_RESPONSE',
        message: 'Received a non-JSON response from the server. Please refresh and try again.',
        correlation_id: res.headers.get('X-Correlation-Id') ?? 'unknown',
      });
    }

    return data as T;
  }

  getMe(): Promise<MeResponse> {
    return this.request<MeResponse>('/me', {}, false);
  }

  revokeCurrentSession() {
    return this.request<{ revoked: boolean }>('/auth/logout', { method: 'POST' }, false);
  }

  updateProfile(displayName: string) {
    return this.request<{ user: MeResponse['user'] }>(
      '/me',
      {
        method: 'PATCH',
        body: JSON.stringify({ displayName }),
      },
      false,
    );
  }

  createOrganization(payload: { name: string; appProfile: string }) {
    return this.request<{ organization: { id: number; name: string; slug: string; appProfile: string } }>(
      '/organizations',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      false,
    );
  }

  updateOrganization(payload: {
    name?: string;
    appProfile?: string;
    quotas?: { maxMembers: number; maxRecords: number; maxApiKeys: number };
  }) {
    return this.request('/tenants/organization', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  getMemberships(): Promise<{ memberships: OrganizationMember[] }> {
    return this.request('/tenants/memberships');
  }

  inviteMember(payload: { email: string; displayName?: string; roleId?: number }) {
    return this.request<{
      membership: { id: number; status: string };
      emailDelivery?: EmailDeliveryInfo;
      notification?: NotificationEntry;
      correlation_id: string;
    }>('/tenants/memberships', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  updateMembershipStatus(membershipId: number, status: 'active' | 'invited' | 'suspended') {
    return this.request(`/tenants/memberships/${membershipId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
  }

  updateMembershipRoles(membershipId: number, roleIds: number[]) {
    return this.request(`/tenants/memberships/${membershipId}/roles`, {
      method: 'PUT',
      body: JSON.stringify({ roleIds }),
    });
  }

  removeMembership(membershipId: number) {
    return this.request<{ deleted: boolean; id: number }>(`/tenants/memberships/${membershipId}`, {
      method: 'DELETE',
    });
  }

  getRoles(): Promise<{ roles: RoleDefinition[]; permissions: PermissionDefinition[] }> {
    return this.request('/tenants/roles');
  }

  createRole(payload: { name: string; description: string; permissionIds: number[] }) {
    return this.request('/tenants/roles', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  updateRole(roleId: number, payload: { name: string; description: string; permissionIds: number[] }) {
    return this.request(`/tenants/roles/${roleId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  }

  deleteRole(roleId: number) {
    return this.request<{ deleted: boolean; id: number }>(`/tenants/roles/${roleId}`, {
      method: 'DELETE',
    });
  }

  registerPermission(payload: { key: string; scope: string; description: string }) {
    return this.request('/tenants/permissions', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  getModules(): Promise<{ modules: TenantModule[] }> {
    return this.request('/tenants/modules');
  }

  setModuleEnabled(moduleKey: string, enabled: boolean) {
    return this.request(`/tenants/modules/${encodeURIComponent(moduleKey)}`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    });
  }

  createModule(payload: {
    appName: string;
    moduleKey?: string;
    recordNoun: string;
    domainSummary?: string;
    statuses: string[];
    supportsPipelineBoard: boolean;
    boardLabel?: string;
  }) {
    return this.request<{ module: TenantModule }>('/tenants/modules', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  deleteModule(moduleKey: string) {
    return this.request<{ deleted: boolean; moduleKey: string }>(
      `/tenants/modules/${encodeURIComponent(moduleKey)}`,
      { method: 'DELETE' },
    );
  }

  saveModuleSchema(
    moduleKey: string,
    payload: {
      customFields?: {
        key: string;
        label: string;
        type: 'text' | 'number' | 'select' | 'date';
        placeholder?: string;
        options?: string[];
      }[];
      statuses?: string[];
      supportsPipelineBoard?: boolean;
      boardLabel?: string;
    },
  ) {
    return this.request<{ module: TenantModule }>(
      `/tenants/modules/${encodeURIComponent(moduleKey)}/schema`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      },
    );
  }

  getRecords(
    moduleKey?: string,
    opts?: { cursor?: string; limit?: number },
  ): Promise<{ records: TenantRecord[]; total?: number; pagination?: CursorPagination }> {
    const params = new URLSearchParams();
    if (moduleKey) params.set('moduleKey', moduleKey);
    if (opts?.cursor) params.set('cursor', opts.cursor);
    if (opts?.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return this.request(`/tenants/records${qs ? `?${qs}` : ''}`);
  }

  createRecord(payload: {
    moduleKey: string;
    title: string;
    status?: string;
    dataJson?: Record<string, unknown>;
  }) {
    return this.request<{ record: TenantRecord }>('/tenants/records', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  updateRecord(
    id: number,
    payload: {
      title?: string;
      status?: string;
      dataJson?: Record<string, unknown>;
      expectedVersion?: number;
    },
  ) {
    return this.request<{ record: TenantRecord }>(`/tenants/records/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  deleteRecord(id: number) {
    return this.request(`/tenants/records/${id}`, {
      method: 'DELETE',
    });
  }

  getAuditLogs(opts?: {
    cursor?: string;
    limit?: number;
    action?: string;
  }): Promise<{ auditLogs: AuditLogEntry[]; pagination?: CursorPagination }> {
    const params = new URLSearchParams();
    if (opts?.cursor) params.set('cursor', opts.cursor);
    if (opts?.limit) params.set('limit', String(opts.limit));
    if (opts?.action) params.set('action', opts.action);
    const qs = params.toString();
    return this.request(`/tenants/audit${qs ? `?${qs}` : ''}`);
  }

  getOutbox(): Promise<{ events: OutboxEventEntry[] }> {
    return this.request('/tenants/outbox');
  }

  dispatchOutbox(simulateFailure = false) {
    return this.request<{ result: { scanned: number; completed: number; failed: number } }>(
      '/tenants/outbox/dispatch',
      {
        method: 'POST',
        body: JSON.stringify({ simulateFailure }),
      },
    );
  }

  retryOutboxEvent(id: number) {
    return this.request(`/tenants/outbox/${id}/retry`, { method: 'POST' });
  }

  getJobs(opts?: { executionTarget?: 'any' | 'cloud' | 'local'; status?: string }): Promise<{
    jobs: BackgroundJobEntry[];
    migrationRequired: boolean;
  }> {
    const params = new URLSearchParams();
    if (opts?.executionTarget) params.set('executionTarget', opts.executionTarget);
    if (opts?.status) params.set('status', opts.status);
    const qs = params.toString();
    return this.request(`/tenants/jobs${qs ? `?${qs}` : ''}`);
  }

  enqueueJob(payload: {
    jobType: string;
    idempotencyKey?: string;
    payload?: Record<string, unknown>;
    executionTarget?: 'any' | 'cloud' | 'local';
    targetDeviceId?: string;
    requiredCapabilities?: string[];
    runImmediately?: boolean;
  }): Promise<{ job: BackgroundJobEntry }> {
    return this.request('/tenants/jobs', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  getWorkers(opts?: { workerMode?: 'cloud' | 'local' }): Promise<{
    workers: {
      onlineCount: number;
      staleCount: number;
      totalRegistered: number;
      staleThresholdSeconds: number;
      nodes: WorkerNodeEntry[];
    };
    queueDepth: Record<string, number>;
    oldestPendingAgeSeconds: Record<string, number>;
  }> {
    const params = new URLSearchParams();
    if (opts?.workerMode) params.set('workerMode', opts.workerMode);
    const qs = params.toString();
    return this.request(`/tenants/workers${qs ? `?${qs}` : ''}`);
  }

  cancelJob(jobId: string) {
    return this.request<{ cancelled: boolean; id: string }>(
      `/tenants/jobs/${encodeURIComponent(jobId)}/cancel`,
      { method: 'POST' },
    );
  }

  retryJob(jobId: string) {
    return this.request<{ retried: boolean; id: string }>(
      `/tenants/jobs/${encodeURIComponent(jobId)}/retry`,
      { method: 'POST' },
    );
  }

  getNotifications(opts?: { cursor?: string; limit?: number }): Promise<{
    notifications: NotificationEntry[];
    emailProvider?: EmailProviderInfo;
    pagination?: CursorPagination;
  }> {
    const params = new URLSearchParams();
    if (opts?.cursor) params.set('cursor', opts.cursor);
    if (opts?.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return this.request(`/tenants/notifications${qs ? `?${qs}` : ''}`);
  }

  getNotificationPreferences(): Promise<{
    preferences: NotificationPreferenceEntry[];
    migrationRequired: boolean;
  }> {
    return this.request('/tenants/notifications/preferences');
  }

  setNotificationPreference(payload: {
    recipient: string;
    channel: 'in-app' | 'email';
    unsubscribed: boolean;
  }) {
    return this.request<{ preference: NotificationPreferenceEntry }>(
      '/tenants/notifications/preferences',
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      },
    );
  }

  sendNotification(payload: {
    channel: 'in-app' | 'email';
    recipient: string;
    subject: string;
    body: string;
  }) {
    return this.request<{
      notification: NotificationEntry;
      delivery?: EmailDeliveryInfo;
      correlation_id: string;
    }>('/tenants/notifications', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  retryNotification(notificationId: number) {
    return this.request<{
      notification: NotificationEntry;
      delivery?: EmailDeliveryInfo;
      correlation_id: string;
    }>(`/tenants/notifications/${notificationId}/retry`, { method: 'POST' });
  }

  getIntegrations(): Promise<{ integrations: IntegrationEntry[] }> {
    return this.request('/tenants/integrations');
  }

  registerIntegration(payload: { adapterKey: string; endpoint: string }) {
    return this.request<{ integration: IntegrationEntry; webhookSecret?: string }>(
      '/tenants/integrations',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  }

  rotateIntegrationSecret(integrationId: number) {
    return this.request<{ integrationId: number; webhookSecret: string }>(
      `/tenants/integrations/${integrationId}/rotate-secret`,
      { method: 'POST' },
    );
  }

  deleteIntegration(integrationId: number) {
    return this.request<{ deleted: boolean; id: number }>(
      `/tenants/integrations/${integrationId}`,
      { method: 'DELETE' },
    );
  }

  testIntegration(integrationId: number) {
    return this.request<{ integration: IntegrationEntry }>(
      `/tenants/integrations/${integrationId}/test`,
      { method: 'POST' },
    );
  }

  async exportTenantData(format: 'json' | 'csv'): Promise<{
    filename: string;
    mimeType: string;
    content: string;
  }> {
    const headers = new Headers();
    if (this.organizationId) {
      headers.set('X-Organization-Id', String(this.organizationId));
    }
    const res = await authFetch(`/api/v1/tenants/export?format=${format}`, { headers });
    const content = await res.text();
    if (!res.ok) {
      let msg = `Export failed with status ${res.status}`;
      let code = 'EXPORT_ERROR';
      let correlationId = res.headers.get('X-Correlation-Id') ?? 'unknown';
      try {
        const parsed = JSON.parse(content) as { error?: ApiErrorShape };
        if (parsed.error) {
          msg = parsed.error.message;
          code = parsed.error.code;
          correlationId = parsed.error.correlation_id;
        }
      } catch {
        // ignore non-JSON error
      }
      throw new ForgeCoreApiError(res.status, {
        code,
        message: msg,
        correlation_id: correlationId,
      });
    }
    return {
      filename: format === 'csv' ? 'forgecore-records.csv' : 'forgecore-tenant-export.json',
      mimeType: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8',
      content,
    };
  }

  importTenantData(payload: { records: unknown[]; modules?: unknown[] }) {
    return this.request<{
      recordsRestored: number;
      skippedDuplicates: number;
      modulesRestored: number;
    }>('/tenants/import', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  getApiKeys(): Promise<{ apiKeys: TenantApiKey[]; migrationRequired: boolean }> {
    return this.request('/tenants/api-keys');
  }

  createApiKey(payload: { name: string; permissions: string[] }): Promise<{
    rawKey: string;
    apiKey: TenantApiKey;
  }> {
    return this.request('/tenants/api-keys', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  revokeApiKey(keyId: number) {
    return this.request<{ revoked: boolean; id: number }>(`/tenants/api-keys/${keyId}`, {
      method: 'DELETE',
    });
  }

  getDevices(): Promise<{ devices: PairedDevice[]; migrationRequired?: boolean }> {
    return this.request('/tenants/devices');
  }

  createDevicePairCode(payload: {
    platform: 'web' | 'mobile' | 'desktop';
    deviceName?: string;
    capabilities?: Record<string, unknown>;
  }): Promise<{ pairingCode: string; expiresAt: string; device: PairedDevice }> {
    return this.request('/tenants/devices/pair-code', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  claimDevicePairCode(payload: {
    pairingCode: string;
    deviceId: string;
    platform?: 'web' | 'mobile' | 'desktop';
    deviceName?: string;
    capabilities?: Record<string, unknown>;
  }): Promise<{ device: PairedDevice }> {
    return this.request('/tenants/devices/claim', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  heartbeatDevice(
    deviceId: string,
    capabilities?: Record<string, unknown>,
  ): Promise<{ device: PairedDevice }> {
    return this.request(`/tenants/devices/${encodeURIComponent(deviceId)}/heartbeat`, {
      method: 'POST',
      body: JSON.stringify({ capabilities }),
    });
  }

  revokeDevice(deviceId: string): Promise<{ revoked: boolean; device: PairedDevice }> {
    return this.request(`/tenants/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE',
    });
  }

  syncPull(opts?: { since?: string; cursor?: string; limit?: number }): Promise<SyncPullResponse> {
    const params = new URLSearchParams();
    if (opts?.since) params.set('since', opts.since);
    if (opts?.cursor) params.set('cursor', opts.cursor);
    if (opts?.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return this.request(`/tenants/sync/pull${qs ? `?${qs}` : ''}`);
  }

  syncPush(payload: { deviceId: string; mutations: SyncMutation[] }): Promise<SyncPushResponse> {
    return this.request('/tenants/sync/push', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  getSyncConflicts(status: 'open' | 'all' = 'open'): Promise<{ conflicts: SyncConflict[]; migrationRequired?: boolean }> {
    return this.request(`/tenants/sync/conflicts?status=${status}`);
  }

  resolveSyncConflict(
    conflictId: number,
    payload: {
      resolution: 'local' | 'server' | 'merge';
      mergedTitle?: string;
      mergedStatus?: string;
      mergedDataJson?: Record<string, unknown>;
    },
  ): Promise<{ conflict: SyncConflict; record: TenantRecord }> {
    return this.request(`/tenants/sync/conflicts/${conflictId}/resolve`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  extractAiCapture(payload: {
    sourceType: AiSourceType;
    targetModuleKey: string;
    filename?: string;
    mimeType?: string;
    contentBase64?: string;
    textInput?: string;
  }): Promise<{ reviewItem: AiReviewItem }> {
    return this.request('/tenants/ai/extract', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  getAiReviews(status: 'pending_review' | 'approved' | 'rejected' | 'all' = 'all'): Promise<{
    reviewItems: AiReviewItem[];
    migrationRequired?: boolean;
  }> {
    return this.request(`/tenants/ai/reviews?status=${status}`);
  }

  approveAiReview(
    reviewId: number,
    payload?: {
      title?: string;
      status?: string;
      dataJson?: Record<string, unknown>;
      reviewNote?: string;
    },
  ): Promise<{ reviewItem: AiReviewItem; record: TenantRecord }> {
    return this.request(`/tenants/ai/reviews/${reviewId}/approve`, {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    });
  }

  rejectAiReview(
    reviewId: number,
    payload?: { reviewNote?: string },
  ): Promise<{ reviewItem: AiReviewItem }> {
    return this.request(`/tenants/ai/reviews/${reviewId}/reject`, {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    });
  }

  runSecurityCheck(): Promise<SecurityCheckResult> {
    return this.request('/tenants/security-check', { method: 'POST' });
  }
}

export const forgeCoreClient = new ForgeCoreClient();
