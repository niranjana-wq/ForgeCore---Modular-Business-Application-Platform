import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

type Row = Record<string, unknown>;

export interface MockAuthUserRecord {
  id: string;
  email: string;
  password: string;
  email_confirmed_at: string | null;
  user_metadata: Record<string, unknown>;
}

interface Filter {
  type: 'eq' | 'neq' | 'in' | 'is' | 'like' | 'ilike' | 'gt' | 'gte' | 'lt' | 'lte' | 'or';
  col: string;
  val: unknown;
}

export class InMemorySupabase {
  tables: Record<string, Row[]> = {
    users: [],
    organizations: [],
    organization_memberships: [],
    roles: [],
    permissions: [],
    role_permissions: [],
    membership_roles: [],
    audit_logs: [],
    outbox_events: [],
    notification_records: [],
    integration_records: [],
    tenant_modules: [],
    tenant_records: [],
    tenant_api_keys: [],
    background_jobs: [],
    processed_events: [],
    notification_preferences: [],
    idempotency_keys: [],
    revoked_sessions: [],
    worker_nodes: [],
    rate_limit_buckets: [],
    paired_devices: [],
    sync_conflicts: [],
    ai_review_items: [],
  };

  private sequences: Record<string, number> = {};
  authUsers = new Map<string, MockAuthUserRecord>();
  tokens = new Map<string, { uid: string; expiresAt: number }>();
  failNextInsertOnTable: string | null = null;
  failNextSelectOnTable: string | null = null;
  signOutCalls: { jwt: string; scope: string }[] = [];

  private nextId(table: string): number | string {
    if (table === 'background_jobs') {
      return crypto.randomUUID();
    }
    const next = (this.sequences[table] ?? 0) + 1;
    this.sequences[table] = next;
    return next;
  }

  private buildRowWithDefaults(table: string, row: Row): Row {
    const now = new Date().toISOString();
    const out: Row = {
      ...row,
      id: row.id ?? this.nextId(table),
      created_at: row.created_at ?? now,
    };
    if (table === 'tenant_records') {
      out.updated_at = out.updated_at ?? now;
      out.deleted_at = out.deleted_at ?? null;
      out.data_json = out.data_json ?? {};
      out.version = out.version ?? 1;
    }
    if (table === 'tenant_modules') {
      out.updated_at = out.updated_at ?? now;
      out.config_json = out.config_json ?? {};
    }
    if (table === 'outbox_events') {
      out.version = out.version ?? '1.0';
      out.status = out.status ?? 'pending';
      out.attempts = out.attempts ?? 0;
      out.max_attempts = out.max_attempts ?? 5;
      out.next_attempt_at = out.next_attempt_at ?? now;
      out.last_error = out.last_error ?? null;
      out.processed_at = out.processed_at ?? null;
    }
    if (table === 'background_jobs') {
      out.status = out.status ?? 'queued';
      out.execution_target = out.execution_target ?? 'any';
      out.target_device_id = out.target_device_id ?? null;
      out.required_capabilities = out.required_capabilities ?? [];
      out.attempts = out.attempts ?? 0;
      out.max_attempts = out.max_attempts ?? 5;
      out.scheduled_at = out.scheduled_at ?? now;
      out.lease_owner = out.lease_owner ?? null;
      out.lease_expires_at = out.lease_expires_at ?? null;
      out.heartbeat_at = out.heartbeat_at ?? null;
      out.completed_at = out.completed_at ?? null;
      out.last_error = out.last_error ?? null;
    }
    if (table === 'integration_records') {
      out.attempts = out.attempts ?? 0;
      out.credentials_encrypted = out.credentials_encrypted ?? null;
    }
    if (table === 'tenant_api_keys') {
      out.last_used_at = out.last_used_at ?? null;
      out.revoked_at = out.revoked_at ?? null;
    }
    if (table === 'notification_preferences') {
      out.updated_at = out.updated_at ?? now;
    }
    if (table === 'permissions') {
      out.organization_id = out.organization_id ?? null;
    }
    return out;
  }

  private txInsert(table: string, row: Row): Row {
    if (this.failNextInsertOnTable === table) {
      this.failNextInsertOnTable = null;
      const err = new Error(`Injected write failure on table "${table}"`) as Error & { code?: string };
      err.code = '23514';
      throw err;
    }
    if (table === 'organizations') {
      const slug = String(row.slug ?? '');
      if (this.tables.organizations.some((o) => String(o.slug) === slug)) {
        const err = new Error('duplicate key value violates unique constraint "organizations_slug_key"') as Error & { code?: string };
        err.code = '23505';
        throw err;
      }
    }
    if (table === 'outbox_events') {
      const eventId = String(row.event_id ?? '');
      if (this.tables.outbox_events.some((e) => String(e.event_id) === eventId)) {
        const err = new Error('duplicate key value violates unique constraint "outbox_events_event_id_key"') as Error & { code?: string };
        err.code = '23505';
        throw err;
      }
    }
    const created = this.buildRowWithDefaults(table, row);
    this.tables[table].push(created);
    return { ...created };
  }

  issueJwtToken(uid: string, ttlSeconds = 3600): string {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
    const payload = Buffer.from(
      JSON.stringify({ sub: uid, role: 'authenticated', exp, jti: crypto.randomUUID() }),
    ).toString('base64url');
    const sig = crypto.createHmac('sha256', 'mock-jwt-secret').update(`${header}.${payload}`).digest('base64url');
    const jwt = `${header}.${payload}.${sig}`;
    this.tokens.set(jwt, { uid, expiresAt: exp * 1000 });
    return jwt;
  }

  seedUserAndSignIn(email: string, password = 'Password123!', fullName = 'Test User') {
    const uid = crypto.randomUUID();
    const record: MockAuthUserRecord = {
      id: uid,
      email: email.toLowerCase(),
      password,
      email_confirmed_at: new Date().toISOString(),
      user_metadata: { full_name: fullName },
    };
    this.authUsers.set(uid, record);
    return { uid, token: this.issueJwtToken(uid) };
  }

  confirmUserEmail(email: string): boolean {
    const normalized = email.trim().toLowerCase();
    for (const u of this.authUsers.values()) {
      if (u.email === normalized) {
        u.email_confirmed_at = new Date().toISOString();
        return true;
      }
    }
    return false;
  }

  auth = {
    resend: async () => {
      return { data: {}, error: null };
    },
    admin: {
      createUser: async (params: {
        email: string;
        password: string;
        email_confirm?: boolean;
        user_metadata?: Record<string, unknown>;
      }) => {
        const normalized = params.email.trim().toLowerCase();
        for (const u of this.authUsers.values()) {
          if (u.email === normalized) {
            return { data: { user: null }, error: { message: 'User already registered' } };
          }
        }
        const uid = crypto.randomUUID();
        const confirmedAt = params.email_confirm ? new Date().toISOString() : null;
        const user: MockAuthUserRecord = {
          id: uid,
          email: normalized,
          password: params.password,
          email_confirmed_at: confirmedAt,
          user_metadata: params.user_metadata ?? {},
        };
        this.authUsers.set(uid, user);
        return {
          data: {
            user: {
              id: uid,
              email: normalized,
              email_confirmed_at: confirmedAt,
              user_metadata: user.user_metadata,
            },
          },
          error: null,
        };
      },
      updateUserById: async (uid: string, attrs: { user_metadata?: Record<string, unknown>; password?: string }) => {
        const existing = this.authUsers.get(uid);
        if (!existing) return { data: { user: null }, error: { message: 'User not found' } };
        if (attrs.user_metadata) existing.user_metadata = { ...existing.user_metadata, ...attrs.user_metadata };
        if (attrs.password) existing.password = attrs.password;
        return { data: { user: existing }, error: null };
      },
      signOut: async (jwt: string, scope: 'global' | 'local' | 'others' = 'global') => {
        this.signOutCalls.push({ jwt, scope });
        const tokenEntry = this.tokens.get(jwt);
        if (scope === 'global' && tokenEntry) {
          for (const [k, v] of this.tokens.entries()) {
            if (v.uid === tokenEntry.uid) {
              this.tokens.delete(k);
            }
          }
        } else {
          this.tokens.delete(jwt);
        }
        return { data: null, error: null };
      },
    },
    getUser: async (token: string) => {
      const entry = this.tokens.get(token);
      if (!entry || entry.expiresAt <= Date.now()) {
        return { data: { user: null }, error: { message: 'Invalid or expired JWT' } };
      }
      const user = this.authUsers.get(entry.uid);
      if (!user) return { data: { user: null }, error: { message: 'User not found' } };
      return {
        data: {
          user: {
            id: user.id,
            email: user.email,
            email_confirmed_at: user.email_confirmed_at,
            user_metadata: user.user_metadata,
          },
        },
        error: null,
      };
    },
  };

  from(table: string) {
    return new MockQueryBuilder(this, table);
  }

  async rpc(fnName: string, params: Record<string, unknown> = {}) {
    const tablesSnapshot = structuredClone(this.tables);
    const seqSnapshot = { ...this.sequences };

    try {
      if (fnName === 'tx_create_tenant_record') {
        const orgId = Number(params.p_organization_id);
        const moduleKey = String(params.p_module_key);
        const title = String(params.p_title);
        const status = String(params.p_status);
        const dataJson = (params.p_data_json ?? {}) as Record<string, unknown>;
        const createdByUid = String(params.p_created_by_uid);
        const actorUserId = params.p_actor_user_id != null ? Number(params.p_actor_user_id) : null;
        const actorEmail = String(params.p_actor_email);
        const correlationId = String(params.p_correlation_id);
        const eventId = String(params.p_event_id);
        const extraEvents = Array.isArray(params.p_extra_events) ? (params.p_extra_events as Row[]) : [];
        const auditMeta = (params.p_audit_metadata ?? {}) as Record<string, unknown>;

        const rec = this.txInsert('tenant_records', {
          organization_id: orgId,
          module_key: moduleKey,
          title,
          status,
          data_json: dataJson,
          created_by_uid: createdByUid,
        });

        this.txInsert('outbox_events', {
          event_id: eventId,
          organization_id: orgId,
          event_type: 'record.created',
          version: '1.0',
          correlation_id: correlationId,
          payload_json: { record_id: rec.id, module_key: moduleKey, title },
          status: 'pending',
          attempts: 0,
        });

        for (const evt of extraEvents) {
          this.txInsert('outbox_events', {
            event_id: String(evt.event_id ?? crypto.randomUUID()),
            organization_id: orgId,
            event_type: String(evt.event_type ?? 'record.updated'),
            version: '1.0',
            correlation_id: correlationId,
            payload_json: {
              ...((evt.payload_json ?? {}) as Record<string, unknown>),
              record_id: rec.id,
            },
            status: 'pending',
            attempts: 0,
          });
        }

        this.txInsert('audit_logs', {
          organization_id: orgId,
          actor_user_id: actorUserId,
          actor_email: actorEmail,
          action: 'RECORD_CREATED',
          resource_type: 'tenant_record',
          resource_id: String(rec.id),
          correlation_id: correlationId,
          metadata_json: auditMeta,
        });

        return { data: rec, error: null };
      }

      if (fnName === 'tx_update_tenant_record') {
        const orgId = Number(params.p_organization_id);
        const recordId = Number(params.p_record_id);
        const title = params.p_title != null ? String(params.p_title) : null;
        const status = params.p_status != null ? String(params.p_status) : null;
        const hasDataJson = Boolean(params.p_has_data_json);
        const dataJson = (params.p_data_json ?? {}) as Record<string, unknown>;
        const actorUserId = params.p_actor_user_id != null ? Number(params.p_actor_user_id) : null;
        const actorEmail = String(params.p_actor_email);
        const correlationId = String(params.p_correlation_id);
        const events = Array.isArray(params.p_events) ? (params.p_events as Row[]) : [];
        const auditMeta = (params.p_audit_metadata ?? {}) as Record<string, unknown>;

        const row = this.tables.tenant_records.find(
          (r) => Number(r.id) === recordId && Number(r.organization_id) === orgId && !r.deleted_at,
        );
        if (!row) {
          throw new Error('RECORD_NOT_FOUND');
        }
        const expectedVersion =
          params.p_expected_version !== undefined && params.p_expected_version !== null
            ? Number(params.p_expected_version)
            : null;
        const currentVersion = Number(row.version ?? 1);
        if (expectedVersion !== null && currentVersion !== expectedVersion) {
          throw new Error(`VERSION_CONFLICT:${currentVersion}`);
        }
        row.updated_at = new Date().toISOString();
        row.version = currentVersion + 1;
        if (title !== null) row.title = title;
        if (status !== null) row.status = status;
        if (hasDataJson) row.data_json = dataJson;

        for (const evt of events) {
          this.txInsert('outbox_events', {
            event_id: String(evt.event_id ?? crypto.randomUUID()),
            organization_id: orgId,
            event_type: String(evt.event_type ?? 'record.updated'),
            version: '1.0',
            correlation_id: correlationId,
            payload_json: {
              ...((evt.payload_json ?? {}) as Record<string, unknown>),
              record_id: row.id,
            },
            status: 'pending',
            attempts: 0,
          });
        }

        this.txInsert('audit_logs', {
          organization_id: orgId,
          actor_user_id: actorUserId,
          actor_email: actorEmail,
          action: 'RECORD_UPDATED',
          resource_type: 'tenant_record',
          resource_id: String(row.id),
          correlation_id: correlationId,
          metadata_json: auditMeta,
        });

        return { data: { ...row }, error: null };
      }

      if (fnName === 'tx_delete_tenant_record') {
        const orgId = Number(params.p_organization_id);
        const recordId = Number(params.p_record_id);
        const actorUserId = params.p_actor_user_id != null ? Number(params.p_actor_user_id) : null;
        const actorEmail = String(params.p_actor_email);
        const correlationId = String(params.p_correlation_id);
        const eventId = String(params.p_event_id);

        const row = this.tables.tenant_records.find(
          (r) => Number(r.id) === recordId && Number(r.organization_id) === orgId && !r.deleted_at,
        );
        if (!row) {
          throw new Error('RECORD_NOT_FOUND');
        }
        const now = new Date().toISOString();
        row.deleted_at = now;
        row.updated_at = now;

        this.txInsert('outbox_events', {
          event_id: eventId,
          organization_id: orgId,
          event_type: 'record.deleted',
          version: '1.0',
          correlation_id: correlationId,
          payload_json: {
            record_id: row.id,
            module_key: row.module_key,
            title: row.title,
          },
          status: 'pending',
          attempts: 0,
        });

        this.txInsert('audit_logs', {
          organization_id: orgId,
          actor_user_id: actorUserId,
          actor_email: actorEmail,
          action: 'RECORD_DELETED',
          resource_type: 'tenant_record',
          resource_id: String(row.id),
          correlation_id: correlationId,
          metadata_json: { module_key: row.module_key, soft_deleted: true },
        });

        return { data: { deleted: true, id: row.id, deleted_at: row.deleted_at }, error: null };
      }

      if (fnName === 'tx_create_organization_with_defaults') {
        const name = String(params.p_name);
        const slug = String(params.p_slug);
        const appProfile = String(params.p_app_profile);
        const settingsJson = (params.p_settings_json ?? {}) as Record<string, unknown>;
        const ownerUserId = Number(params.p_owner_user_id);
        const ownerEmail = String(params.p_owner_email);
        const ownerUid = String(params.p_owner_uid);
        const correlationId = String(params.p_correlation_id);
        const eventId = String(params.p_event_id);
        const perms = Array.isArray(params.p_permissions) ? (params.p_permissions as Row[]) : [];

        for (const p of perms) {
          const pKey = String(p.key);
          if (
            !this.tables.permissions.some(
              (existing) => existing.organization_id == null && String(existing.key) === pKey,
            )
          ) {
            this.txInsert('permissions', {
              key: pKey,
              scope: String(p.scope ?? 'core'),
              description: String(p.description ?? ''),
              organization_id: null,
            });
          }
        }

        const org = this.txInsert('organizations', {
          name,
          slug,
          app_profile: appProfile,
          settings_json: settingsJson,
        });
        const orgId = Number(org.id);

        const ownerRole = this.txInsert('roles', {
          organization_id: orgId,
          key: 'owner',
          name: 'Organization Owner',
          description: 'Full administrative control over organization, RBAC, and modules',
        });
        const operatorRole = this.txInsert('roles', {
          organization_id: orgId,
          key: 'operator',
          name: 'Operator',
          description: 'Read/write tenant records and inspect audit & notifications',
        });
        const viewerRole = this.txInsert('roles', {
          organization_id: orgId,
          key: 'viewer',
          name: 'Viewer',
          description: 'Read-only access to tenant records',
        });

        const operatorKeys = new Set([
          'records.read',
          'records.write',
          'audit.read',
          'notifications.send',
          'leads.read',
          'leads.create',
          'leads.estimate',
          'employees.read',
          'leave.request',
          'attendance.record',
          'artcraft.read',
          'artcraft.create',
          'artcraft.review',
        ]);

        for (const perm of this.tables.permissions) {
          if (perm.organization_id != null) continue;
          this.txInsert('role_permissions', { role_id: ownerRole.id, permission_id: perm.id });
          if (operatorKeys.has(String(perm.key))) {
            this.txInsert('role_permissions', { role_id: operatorRole.id, permission_id: perm.id });
          }
          if (String(perm.key) === 'records.read') {
            this.txInsert('role_permissions', { role_id: viewerRole.id, permission_id: perm.id });
          }
        }

        const membership = this.txInsert('organization_memberships', {
          organization_id: orgId,
          user_id: ownerUserId,
          status: 'active',
        });

        this.txInsert('membership_roles', {
          membership_id: membership.id,
          role_id: ownerRole.id,
        });

        this.txInsert('tenant_modules', {
          organization_id: orgId,
          module_key: 'core.records',
          enabled: true,
          config_json: { label: 'Core Records' },
        });
        this.txInsert('tenant_modules', {
          organization_id: orgId,
          module_key: 'variation.leadflow',
          enabled: appProfile === 'leadflow',
          config_json: { label: 'LeadFlow Variation' },
        });
        this.txInsert('tenant_modules', {
          organization_id: orgId,
          module_key: 'variation.hrflow',
          enabled: appProfile === 'hrflow',
          config_json: { label: 'HRFlow Variation' },
        });
        this.txInsert('tenant_modules', {
          organization_id: orgId,
          module_key: 'variation.artcraft',
          enabled: appProfile === 'artcraft',
          config_json: { label: 'ArtCraft Creative Studio' },
        });

        const starterModule =
          appProfile === 'leadflow'
            ? 'variation.leadflow'
            : appProfile === 'hrflow'
              ? 'variation.hrflow'
              : appProfile === 'artcraft'
                ? 'variation.artcraft'
                : 'core.records';
        const starterTitle =
          appProfile === 'leadflow'
            ? 'HVAC Estimate — Northside Plaza'
            : appProfile === 'hrflow'
              ? 'Employee Onboarding — Engineering'
              : appProfile === 'artcraft'
                ? 'Brand Identity System — Horizon Atelier'
                : 'Baseline Tenant Record';
        const starterStatus =
          appProfile === 'leadflow'
            ? 'new'
            : appProfile === 'hrflow'
              ? 'submitted'
              : appProfile === 'artcraft'
                ? 'concept'
                : 'active';

        const starterRec = this.txInsert('tenant_records', {
          organization_id: orgId,
          module_key: starterModule,
          title: starterTitle,
          status: starterStatus,
          data_json: { template: appProfile, owner: ownerEmail },
          created_by_uid: ownerUid,
        });

        this.txInsert('outbox_events', {
          event_id: eventId,
          organization_id: orgId,
          event_type: 'organization.provisioned',
          version: '1.0',
          correlation_id: correlationId,
          payload_json: {
            organization_id: orgId,
            app_profile: appProfile,
            starter_record_id: starterRec.id,
          },
          status: 'completed',
          attempts: 1,
          processed_at: new Date().toISOString(),
        });

        this.txInsert('notification_records', {
          organization_id: orgId,
          channel: 'in-app',
          recipient: ownerEmail,
          subject: 'Workspace Foundation Provisioned',
          body: `Tenant workspace initialized with ${appProfile} profile and RBAC defaults.`,
          status: 'delivered',
          correlation_id: correlationId,
        });

        this.txInsert('integration_records', {
          organization_id: orgId,
          adapter_key: 'webhook.outbound',
          endpoint: 'https://events.example.internal/forgecore-hook',
          status: 'configured',
          attempts: 0,
          last_outcome: 'Adapter registered; ready for outbox dispatch.',
          correlation_id: correlationId,
        });

        this.txInsert('audit_logs', {
          organization_id: orgId,
          actor_user_id: ownerUserId,
          actor_email: ownerEmail,
          action: 'ORGANIZATION_CREATED',
          resource_type: 'organization',
          resource_id: String(orgId),
          correlation_id: correlationId,
          metadata_json: { app_profile: appProfile },
        });

        return { data: { organization: org, membership_id: membership.id }, error: null };
      }

      if (fnName === 'tx_invite_member') {
        const orgId = Number(params.p_organization_id);
        const normEmail = String(params.p_email).trim().toLowerCase();
        const displayName = String(params.p_display_name);
        const roleId = params.p_role_id != null ? Number(params.p_role_id) : null;
        const maxMembers = Number(params.p_max_members);
        const actorUserId = params.p_actor_user_id != null ? Number(params.p_actor_user_id) : null;
        const actorEmail = String(params.p_actor_email);
        const correlationId = String(params.p_correlation_id);
        const eventId = String(params.p_event_id);

        let userRow = this.tables.users.find((u) => String(u.email).trim().toLowerCase() === normEmail);
        if (!userRow) {
          userRow = this.txInsert('users', {
            uid: `invited-${crypto.randomUUID()}`,
            email: normEmail,
            display_name: displayName,
          });
        }

        const existingMem = this.tables.organization_memberships.find(
          (m) => Number(m.organization_id) === orgId && Number(m.user_id) === Number(userRow!.id),
        );
        if (existingMem) {
          throw new Error('ALREADY_MEMBER');
        }

        const memberCount = this.tables.organization_memberships.filter(
          (m) => Number(m.organization_id) === orgId,
        ).length;
        if (memberCount >= maxMembers) {
          throw new Error(`QUOTA_EXCEEDED:${memberCount}`);
        }

        const mem = this.txInsert('organization_memberships', {
          organization_id: orgId,
          user_id: userRow.id,
          status: 'invited',
        });

        if (roleId && roleId > 0) {
          const validRole = this.tables.roles.find(
            (r) => Number(r.id) === roleId && Number(r.organization_id) === orgId,
          );
          if (validRole) {
            this.txInsert('membership_roles', {
              membership_id: mem.id,
              role_id: validRole.id,
            });
          }
        }

        this.txInsert('outbox_events', {
          event_id: eventId,
          organization_id: orgId,
          event_type: 'member.invited',
          version: '1.0',
          correlation_id: correlationId,
          payload_json: { membership_id: mem.id, email: normEmail },
          status: 'pending',
          attempts: 0,
        });

        this.txInsert('audit_logs', {
          organization_id: orgId,
          actor_user_id: actorUserId,
          actor_email: actorEmail,
          action: 'MEMBER_INVITED',
          resource_type: 'organization_membership',
          resource_id: String(mem.id),
          correlation_id: correlationId,
          metadata_json: { invited_email: normEmail },
        });

        return { data: { membership: mem, target_user_id: userRow.id }, error: null };
      }

      if (fnName === 'tx_import_tenant_data') {
        const orgId = Number(params.p_organization_id);
        const actorUserId = params.p_actor_user_id != null ? Number(params.p_actor_user_id) : null;
        const actorEmail = String(params.p_actor_email);
        const actorUid = String(params.p_actor_uid);
        const correlationId = String(params.p_correlation_id);
        const eventId = String(params.p_event_id);
        const maxRecords = Number(params.p_max_records);
        const modules = Array.isArray(params.p_modules) ? (params.p_modules as Row[]) : [];
        const records = Array.isArray(params.p_records) ? (params.p_records as Row[]) : [];

        let modulesRestored = 0;
        for (const mod of modules) {
          const modKey = String(mod.module_key ?? '').trim();
          if (!modKey) continue;
          const existingMod = this.tables.tenant_modules.find(
            (tm) => Number(tm.organization_id) === orgId && String(tm.module_key) === modKey,
          );
          if (existingMod) {
            existingMod.enabled = Boolean(mod.enabled);
            existingMod.config_json = (mod.config_json ?? {}) as Record<string, unknown>;
            existingMod.updated_at = new Date().toISOString();
          } else {
            this.txInsert('tenant_modules', {
              organization_id: orgId,
              module_key: modKey,
              enabled: Boolean(mod.enabled),
              config_json: (mod.config_json ?? {}) as Record<string, unknown>,
            });
          }
          modulesRestored += 1;
        }

        const seenKeys = new Set(
          this.tables.tenant_records
            .filter((r) => Number(r.organization_id) === orgId && !r.deleted_at)
            .map((r) => `${String(r.module_key)}::${String(r.title).toLowerCase()}`),
        );

        const pending: { module_key: string; title: string; status: string; data_json: Record<string, unknown> }[] = [];
        let skippedDuplicates = 0;
        for (const rec of records) {
          const modKey = String(rec.module_key ?? 'core.records').trim();
          const title = String(rec.title ?? '').trim().slice(0, 200);
          if (!title) continue;
          const dedup = `${modKey}::${title.toLowerCase()}`;
          if (seenKeys.has(dedup)) {
            skippedDuplicates += 1;
            continue;
          }
          seenKeys.add(dedup);
          pending.push({
            module_key: modKey,
            title,
            status: String(rec.status ?? '').trim() || 'open',
            data_json: (rec.data_json ?? {}) as Record<string, unknown>,
          });
        }

        const currentRecords = this.tables.tenant_records.filter(
          (r) => Number(r.organization_id) === orgId && !r.deleted_at,
        ).length;
        if (currentRecords + pending.length > maxRecords) {
          throw new Error(`QUOTA_EXCEEDED:${currentRecords}:${pending.length}`);
        }

        for (const item of pending) {
          this.txInsert('tenant_records', {
            organization_id: orgId,
            module_key: item.module_key,
            title: item.title,
            status: item.status,
            data_json: item.data_json,
            created_by_uid: actorUid,
          });
        }

        this.txInsert('outbox_events', {
          event_id: eventId,
          organization_id: orgId,
          event_type: 'tenant.backup_restored',
          version: '1.0',
          correlation_id: correlationId,
          payload_json: {
            records_restored: pending.length,
            skipped_duplicates: skippedDuplicates,
            modules_restored: modulesRestored,
          },
          status: 'pending',
          attempts: 0,
        });

        this.txInsert('audit_logs', {
          organization_id: orgId,
          actor_user_id: actorUserId,
          actor_email: actorEmail,
          action: 'TENANT_DATA_RESTORED',
          resource_type: 'organization',
          resource_id: String(orgId),
          correlation_id: correlationId,
          metadata_json: {
            records_restored: pending.length,
            skipped_duplicates: skippedDuplicates,
            modules_restored: modulesRestored,
          },
        });

        return {
          data: {
            recordsRestored: pending.length,
            skippedDuplicates,
            modulesRestored,
          },
          error: null,
        };
      }

      if (fnName === 'tx_claim_background_jobs') {
        const workerId = String(params.p_worker_id);
        const limit = Math.max(1, Math.min(Number(params.p_limit ?? 20), 100));
        const leaseSeconds = Math.max(5, Number(params.p_lease_seconds ?? 30));
        const orgFilter =
          params.p_organization_id != null ? Number(params.p_organization_id) : null;
        const workerMode =
          params.p_worker_mode === 'local'
            ? 'local'
            : params.p_worker_mode != null
              ? 'cloud'
              : null;
        const deviceId =
          typeof params.p_device_id === 'string' && params.p_device_id.trim()
            ? params.p_device_id.trim()
            : null;
        const workerCaps = Array.isArray(params.p_capabilities)
          ? new Set(params.p_capabilities.map((c) => String(c).trim().toLowerCase()).filter(Boolean))
          : null;
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const leaseExpiresAt = new Date(nowMs + leaseSeconds * 1000).toISOString();

        const eligible = this.tables.background_jobs
          .filter((j) => {
            if (orgFilter !== null && Number(j.organization_id) !== orgFilter) return false;
            const jobTarget = String(j.execution_target ?? 'any');
            if (workerMode !== null && jobTarget !== 'any' && jobTarget !== workerMode) {
              return false;
            }
            const jobTargetDevice =
              typeof j.target_device_id === 'string' && j.target_device_id.trim()
                ? j.target_device_id.trim()
                : null;
            if (jobTargetDevice && jobTargetDevice !== deviceId) {
              return false;
            }
            const reqCaps = Array.isArray(j.required_capabilities)
              ? j.required_capabilities.map((c) => String(c).trim().toLowerCase()).filter(Boolean)
              : [];
            if (reqCaps.length > 0 && (!workerCaps || !reqCaps.every((c) => workerCaps.has(c)))) {
              return false;
            }
            const st = String(j.status);
            if (st === 'queued' || st === 'failed') {
              if (!j.scheduled_at) return true;
              const schedMs = Date.parse(String(j.scheduled_at));
              return Number.isNaN(schedMs) || schedMs <= nowMs;
            }
            if (st === 'running') {
              if (!j.lease_expires_at) return false;
              const expMs = Date.parse(String(j.lease_expires_at));
              return !Number.isNaN(expMs) && expMs <= nowMs;
            }
            return false;
          })
          .sort((a, b) => {
            const sa = Date.parse(String(a.scheduled_at ?? a.created_at ?? 0));
            const sb = Date.parse(String(b.scheduled_at ?? b.created_at ?? 0));
            if (sa !== sb) return sa - sb;
            return Date.parse(String(a.created_at ?? 0)) - Date.parse(String(b.created_at ?? 0));
          })
          .slice(0, limit);

        const claimed: Row[] = [];
        for (const job of eligible) {
          job.status = 'running';
          job.attempts = Number(job.attempts ?? 0) + 1;
          job.lease_owner = workerId;
          job.lease_expires_at = leaseExpiresAt;
          job.heartbeat_at = nowIso;
          claimed.push({ ...job });
        }

        return { data: claimed, error: null };
      }

      if (fnName === 'tx_claim_outbox_events') {
        const limit = Math.max(1, Math.min(Number(params.p_limit ?? 50), 200));
        const leaseSeconds = Math.max(5, Number(params.p_lease_seconds ?? 30));
        const orgFilter =
          params.p_organization_id != null ? Number(params.p_organization_id) : null;
        const nowMs = Date.now();
        const leaseExpiresAt = new Date(nowMs + leaseSeconds * 1000).toISOString();

        const eligible = this.tables.outbox_events
          .filter((e) => {
            if (orgFilter !== null && Number(e.organization_id) !== orgFilter) return false;
            const st = String(e.status);
            if (st === 'pending' || st === 'failed') {
              if (!e.next_attempt_at) return true;
              const nextMs = Date.parse(String(e.next_attempt_at));
              return Number.isNaN(nextMs) || nextMs <= nowMs;
            }
            if (st === 'processing') {
              if (!e.next_attempt_at) return false;
              const expMs = Date.parse(String(e.next_attempt_at));
              return !Number.isNaN(expMs) && expMs <= nowMs;
            }
            return false;
          })
          .sort((a, b) => Number(a.id) - Number(b.id))
          .slice(0, limit);

        const claimed: Row[] = [];
        for (const evt of eligible) {
          evt.status = 'processing';
          evt.next_attempt_at = leaseExpiresAt;
          claimed.push({ ...evt });
        }

        return { data: claimed, error: null };
      }

      if (fnName === 'tx_heartbeat_background_job') {
        const jobId = String(params.p_job_id);
        const workerId = String(params.p_worker_id);
        const leaseSeconds = Math.max(5, Number(params.p_lease_seconds ?? 30));
        const row = this.tables.background_jobs.find(
          (j) =>
            String(j.id) === jobId &&
            String(j.status) === 'running' &&
            String(j.lease_owner) === workerId,
        );
        if (!row) {
          return { data: false, error: null };
        }
        const nowIso = new Date().toISOString();
        row.lease_expires_at = new Date(Date.now() + leaseSeconds * 1000).toISOString();
        row.heartbeat_at = nowIso;
        return { data: true, error: null };
      }

      if (fnName === 'tx_upsert_worker_heartbeat') {
        const workerId = String(params.p_worker_id);
        const nowIso = new Date().toISOString();
        const existing = this.tables.worker_nodes.find((w) => String(w.worker_id) === workerId);
        const jobsDoneDelta = Math.max(0, Number(params.p_jobs_completed_delta ?? 0));
        const jobsFailDelta = Math.max(0, Number(params.p_jobs_failed_delta ?? 0));
        const outboxDoneDelta = Math.max(0, Number(params.p_outbox_completed_delta ?? 0));
        const outboxFailDelta = Math.max(0, Number(params.p_outbox_failed_delta ?? 0));

        const workerMode = params.p_worker_mode === 'local' ? 'local' : 'cloud';
        const deviceId =
          typeof params.p_device_id === 'string' && params.p_device_id.trim()
            ? params.p_device_id.trim()
            : null;

        if (existing) {
          existing.hostname = String(params.p_hostname ?? existing.hostname ?? '');
          existing.pid = Number(params.p_pid ?? existing.pid ?? 0);
          existing.status = String(params.p_status ?? existing.status ?? 'online');
          existing.worker_mode = workerMode;
          existing.device_id = deviceId;
          existing.capabilities_json = params.p_capabilities_json ?? existing.capabilities_json ?? {};
          existing.poll_interval_ms = Number(params.p_poll_interval_ms ?? existing.poll_interval_ms ?? 5000);
          existing.lease_seconds = Number(params.p_lease_seconds ?? existing.lease_seconds ?? 30);
          existing.jobs_completed = Number(existing.jobs_completed ?? 0) + jobsDoneDelta;
          existing.jobs_failed = Number(existing.jobs_failed ?? 0) + jobsFailDelta;
          existing.outbox_completed = Number(existing.outbox_completed ?? 0) + outboxDoneDelta;
          existing.outbox_failed = Number(existing.outbox_failed ?? 0) + outboxFailDelta;
          existing.last_heartbeat_at = nowIso;
          existing.updated_at = nowIso;
          return { data: { ...existing }, error: null };
        }

        const created: Row = {
          worker_id: workerId,
          hostname: String(params.p_hostname ?? ''),
          pid: Number(params.p_pid ?? 0),
          status: String(params.p_status ?? 'online'),
          worker_mode: workerMode,
          device_id: deviceId,
          capabilities_json: params.p_capabilities_json ?? {},
          poll_interval_ms: Number(params.p_poll_interval_ms ?? 5000),
          lease_seconds: Number(params.p_lease_seconds ?? 30),
          jobs_completed: jobsDoneDelta,
          jobs_failed: jobsFailDelta,
          outbox_completed: outboxDoneDelta,
          outbox_failed: outboxFailDelta,
          last_heartbeat_at: nowIso,
          started_at: nowIso,
          updated_at: nowIso,
        };
        this.tables.worker_nodes.push(created);
        return { data: { ...created }, error: null };
      }

      if (fnName === 'tx_consume_rate_limit') {
        const bucketKey = String(params.p_bucket_key);
        const windowMs = Math.max(1000, Number(params.p_window_ms ?? 60_000));
        const maxReq = Math.max(1, Number(params.p_max_requests ?? 1));
        const nowMs = Date.now();

        let bucket = this.tables.rate_limit_buckets.find((b) => String(b.bucket_key) === bucketKey);
        if (!bucket || Date.parse(String(bucket.reset_at)) <= nowMs) {
          const resetAt = new Date(nowMs + windowMs).toISOString();
          if (!bucket) {
            bucket = {
              bucket_key: bucketKey,
              window_started_at: new Date(nowMs).toISOString(),
              reset_at: resetAt,
              hit_count: 1,
            };
            this.tables.rate_limit_buckets.push(bucket);
          } else {
            bucket.window_started_at = new Date(nowMs).toISOString();
            bucket.reset_at = resetAt;
            bucket.hit_count = 1;
          }
        } else {
          bucket.hit_count = Number(bucket.hit_count ?? 0) + 1;
        }

        const count = Number(bucket.hit_count);
        return {
          data: {
            allowed: count <= maxReq,
            count,
            remaining: Math.max(0, maxReq - count),
            resetAtMs: Date.parse(String(bucket.reset_at)),
          },
          error: null,
        };
      }

      return {
        data: null,
        error: { code: '42883', message: `function public.${fnName} does not exist` },
      };
    } catch (err) {
      this.tables = tablesSnapshot;
      this.sequences = seqSnapshot;
      const typed = err as Error & { code?: string };
      return {
        data: null,
        error: {
          code: typed.code ?? 'P0001',
          message: typed.message ?? 'RPC execution failed',
        },
      };
    }
  }

  asSupabaseClient(): SupabaseClient {
    return this as unknown as SupabaseClient;
  }
}

class MockQueryBuilder {
  private op: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
  private selectCols = '*';
  private countMode: 'exact' | null = null;
  private headOnly = false;
  private payload: unknown = null;
  private upsertOpts: { onConflict?: string; ignoreDuplicates?: boolean } = {};
  private filters: Filter[] = [];
  private orderBy: { col: string; ascending: boolean } | null = null;
  private maxRows: number | null = null;
  private singleMode: 'none' | 'single' | 'maybeSingle' = 'none';

  constructor(
    private db: InMemorySupabase,
    private table: string,
  ) {}

  select(cols = '*', opts?: { count?: 'exact'; head?: boolean }) {
    if (this.op === 'select') {
      this.selectCols = cols;
    }
    if (opts?.count) this.countMode = opts.count;
    if (opts?.head) this.headOnly = true;
    return this;
  }

  insert(rows: Row | Row[]) {
    this.op = 'insert';
    this.payload = Array.isArray(rows) ? rows : [rows];
    return this;
  }

  update(patch: Row) {
    this.op = 'update';
    this.payload = patch;
    return this;
  }

  upsert(rows: Row | Row[], opts?: { onConflict?: string; ignoreDuplicates?: boolean }) {
    this.op = 'upsert';
    this.payload = Array.isArray(rows) ? rows : [rows];
    this.upsertOpts = opts ?? {};
    return this;
  }

  delete() {
    this.op = 'delete';
    return this;
  }

  eq(col: string, val: unknown) {
    this.filters.push({ type: 'eq', col, val });
    return this;
  }

  neq(col: string, val: unknown) {
    this.filters.push({ type: 'neq', col, val });
    return this;
  }

  in(col: string, val: unknown[]) {
    this.filters.push({ type: 'in', col, val });
    return this;
  }

  is(col: string, val: null | boolean) {
    this.filters.push({ type: 'is', col, val });
    return this;
  }

  like(col: string, pattern: string) {
    this.filters.push({ type: 'like', col, val: pattern });
    return this;
  }

  ilike(col: string, pattern: string) {
    this.filters.push({ type: 'ilike', col, val: pattern });
    return this;
  }

  gt(col: string, val: unknown) {
    this.filters.push({ type: 'gt', col, val });
    return this;
  }

  gte(col: string, val: unknown) {
    this.filters.push({ type: 'gte', col, val });
    return this;
  }

  lt(col: string, val: unknown) {
    this.filters.push({ type: 'lt', col, val });
    return this;
  }

  lte(col: string, val: unknown) {
    this.filters.push({ type: 'lte', col, val });
    return this;
  }

  or(expr: string) {
    this.filters.push({ type: 'or', col: '*', val: expr });
    return this;
  }

  order(col: string, opts?: { ascending?: boolean }) {
    this.orderBy = { col, ascending: opts?.ascending !== false };
    return this;
  }

  limit(n: number) {
    this.maxRows = n;
    return this;
  }

  single() {
    this.singleMode = 'single';
    return this.execute();
  }

  maybeSingle() {
    this.singleMode = 'maybeSingle';
    return this.execute();
  }

  then<TResult1 = unknown, TResult2 = never>(
    onfulfilled?: ((value: { data: unknown; error: null; count?: number; status: number }) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ) {
    return this.execute().then(onfulfilled as never, onrejected as never);
  }

  private matches(row: Row): boolean {
    for (const f of this.filters) {
      const rv = row[f.col];
      if (f.type === 'eq') {
        if (rv !== f.val) return false;
      } else if (f.type === 'neq') {
        if (rv === f.val) return false;
      } else if (f.type === 'in') {
        if (!Array.isArray(f.val) || !f.val.includes(rv)) return false;
      } else if (f.type === 'is') {
        if (f.val === null) {
          if (rv !== null && rv !== undefined) return false;
        } else if (rv !== f.val) {
          return false;
        }
      } else if (f.type === 'like') {
        const regex = new RegExp(`^${String(f.val).replace(/%/g, '.*')}$`);
        if (!regex.test(String(rv ?? ''))) return false;
      } else if (f.type === 'ilike') {
        const escaped = String(f.val)
          .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          .replace(/\\%/g, '.*')
          .replace(/\\_/g, '.')
          .replace(/%/g, '.*');
        const regex = new RegExp(`^${escaped}$`, 'i');
        if (!regex.test(String(rv ?? ''))) return false;
      } else if (f.type === 'gt') {
        if (rv === null || rv === undefined) return false;
        if (typeof rv === 'number' && typeof f.val === 'number') {
          if (rv <= f.val) return false;
        } else if (String(rv) <= String(f.val)) {
          return false;
        }
      } else if (f.type === 'gte') {
        if (rv === null || rv === undefined) return false;
        if (typeof rv === 'number' && typeof f.val === 'number') {
          if (rv < f.val) return false;
        } else if (String(rv) < String(f.val)) {
          return false;
        }
      } else if (f.type === 'lt') {
        if (rv === null || rv === undefined) return false;
        if (typeof rv === 'number' && typeof f.val === 'number') {
          if (rv >= f.val) return false;
        } else if (String(rv) >= String(f.val)) {
          return false;
        }
      } else if (f.type === 'lte') {
        if (rv === null || rv === undefined) return false;
        if (typeof rv === 'number' && typeof f.val === 'number') {
          if (rv > f.val) return false;
        } else if (String(rv) > String(f.val)) {
          return false;
        }
      } else if (f.type === 'or') {
        const clauses = String(f.val)
          .split(',')
          .map((c) => c.trim())
          .filter(Boolean);
        const anyMatched = clauses.some((clause) => {
          const parts = clause.split('.');
          if (parts.length < 3) return false;
          const col = parts[0];
          const op = parts[1];
          const rawVal = parts.slice(2).join('.');
          const val = row[col];
          if (op === 'is' && rawVal === 'null') {
            return val === null || val === undefined;
          }
          if (op === 'eq') {
            return String(val ?? '') === rawVal;
          }
          return false;
        });
        if (!anyMatched) return false;
      }
    }
    return true;
  }

  private enrichRelations(row: Row): Row {
    const cloned = { ...row };
    if (this.table === 'organization_memberships') {
      if (this.selectCols.includes('organizations(')) {
        const org = this.db.tables.organizations.find((o) => o.id === row.organization_id) ?? null;
        cloned.organizations = org ? { ...org } : null;
      }
      if (this.selectCols.includes('users(')) {
        const user = this.db.tables.users.find((u) => u.id === row.user_id) ?? null;
        cloned.users = user ? { ...user } : null;
      }
    }
    return cloned;
  }

  private applyDefaults(row: Row): Row {
    const now = new Date().toISOString();
    const out: Row = {
      ...row,
      id: row.id ?? this.db['nextId'](this.table),
      created_at: row.created_at ?? now,
    };
    if (this.table === 'tenant_records') {
      out.updated_at = out.updated_at ?? now;
      out.deleted_at = out.deleted_at ?? null;
      out.data_json = out.data_json ?? {};
      out.version = out.version ?? 1;
    }
    if (this.table === 'tenant_modules') {
      out.updated_at = out.updated_at ?? now;
      out.config_json = out.config_json ?? {};
    }
    if (this.table === 'outbox_events') {
      out.version = out.version ?? '1.0';
      out.status = out.status ?? 'pending';
      out.attempts = out.attempts ?? 0;
      out.max_attempts = out.max_attempts ?? 5;
      out.next_attempt_at = out.next_attempt_at ?? now;
      out.last_error = out.last_error ?? null;
      out.processed_at = out.processed_at ?? null;
    }
    if (this.table === 'background_jobs') {
      out.status = out.status ?? 'queued';
      out.attempts = out.attempts ?? 0;
      out.max_attempts = out.max_attempts ?? 5;
      out.scheduled_at = out.scheduled_at ?? now;
      out.lease_owner = out.lease_owner ?? null;
      out.lease_expires_at = out.lease_expires_at ?? null;
      out.heartbeat_at = out.heartbeat_at ?? null;
      out.completed_at = out.completed_at ?? null;
      out.last_error = out.last_error ?? null;
    }
    if (this.table === 'integration_records') {
      out.attempts = out.attempts ?? 0;
      out.credentials_encrypted = out.credentials_encrypted ?? null;
    }
    if (this.table === 'tenant_api_keys') {
      out.last_used_at = out.last_used_at ?? null;
      out.revoked_at = out.revoked_at ?? null;
    }
    if (this.table === 'notification_preferences') {
      out.updated_at = out.updated_at ?? now;
    }
    if (this.table === 'permissions') {
      out.organization_id = out.organization_id ?? null;
    }
    return out;
  }

  private async execute(): Promise<{
    data: unknown;
    error: { code: string; message: string } | null;
    count?: number;
    status: number;
  }> {
    const rows = this.db.tables[this.table];
    if (!rows) {
      return {
        data: null,
        error: { code: '42P01', message: `relation "${this.table}" does not exist` },
        status: 404,
      };
    }

    let resultRows: Row[] = [];

    if (this.op === 'select') {
      if (this.db.failNextSelectOnTable === this.table) {
        this.db.failNextSelectOnTable = null;
        return {
          data: null,
          error: { code: '08006', message: `Injected select failure on table "${this.table}"` },
          status: 503,
        };
      }
      let matched = rows.filter((r) => this.matches(r));
      const totalCount = matched.length;
      if (this.orderBy) {
        const { col, ascending } = this.orderBy;
        matched = [...matched].sort((a, b) => {
          const av = a[col];
          const bv = b[col];
          if (av === bv) return 0;
          const cmp = av! < bv! ? -1 : 1;
          return ascending ? cmp : -cmp;
        });
      }
      if (this.maxRows !== null) {
        matched = matched.slice(0, this.maxRows);
      }
      if (this.headOnly) {
        return { data: null, error: null, count: totalCount, status: 200 };
      }
      resultRows = matched.map((r) => this.enrichRelations(r));
      if (this.singleMode === 'single') {
        if (resultRows.length !== 1) {
          return { data: null, error: { code: 'PGRST116', message: 'Expected single row' }, status: 406 };
        }
        return { data: resultRows[0], error: null, count: totalCount, status: 200 };
      }
      if (this.singleMode === 'maybeSingle') {
        return { data: resultRows[0] ?? null, error: null, count: totalCount, status: 200 };
      }
      return {
        data: resultRows,
        error: null,
        count: this.countMode === 'exact' ? totalCount : undefined,
        status: 200,
      };
    }

    if (this.op === 'insert') {
      const incoming = this.payload as Row[];
      const inserted = incoming.map((r) => {
        const created = this.applyDefaults(r);
        rows.push(created);
        return { ...created };
      });
      if (this.singleMode === 'single' || this.singleMode === 'maybeSingle') {
        return { data: inserted[0] ?? null, error: null, status: 201 };
      }
      return { data: inserted, error: null, status: 201 };
    }

    if (this.op === 'upsert') {
      const conflictCols = (this.upsertOpts.onConflict ?? 'id')
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean);
      const incoming = this.payload as Row[];
      const out: Row[] = [];
      for (const item of incoming) {
        const existingIdx = rows.findIndex((r) => conflictCols.every((c) => r[c] === item[c]));
        if (existingIdx >= 0) {
          if (!this.upsertOpts.ignoreDuplicates) {
            Object.assign(rows[existingIdx], item);
          }
          out.push({ ...rows[existingIdx] });
        } else {
          const created = this.applyDefaults(item);
          rows.push(created);
          out.push({ ...created });
        }
      }
      if (this.singleMode === 'single' || this.singleMode === 'maybeSingle') {
        return { data: out[0] ?? null, error: null, status: 200 };
      }
      return { data: out, error: null, status: 200 };
    }

    if (this.op === 'update') {
      const patch = this.payload as Row;
      const updated: Row[] = [];
      for (let i = 0; i < rows.length; i++) {
        if (this.matches(rows[i])) {
          Object.assign(rows[i], patch);
          updated.push({ ...rows[i] });
        }
      }
      if (this.singleMode === 'single') {
        if (updated.length !== 1) {
          return { data: null, error: { code: 'PGRST116', message: 'Row not found' }, status: 406 };
        }
        return { data: updated[0], error: null, status: 200 };
      }
      if (this.singleMode === 'maybeSingle') {
        return { data: updated[0] ?? null, error: null, status: 200 };
      }
      return { data: updated, error: null, status: 200 };
    }

    if (this.op === 'delete') {
      const removed: Row[] = [];
      for (let i = rows.length - 1; i >= 0; i--) {
        if (this.matches(rows[i])) {
          const [del] = rows.splice(i, 1);
          removed.unshift({ ...del });
        }
      }
      return { data: removed, error: null, status: 200 };
    }

    return { data: [], error: null, status: 200 };
  }
}
