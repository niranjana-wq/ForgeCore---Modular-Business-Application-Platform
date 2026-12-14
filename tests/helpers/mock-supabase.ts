import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

type Row = Record<string, unknown>;

export interface MockAuthUserRecord {
  id: string;
  email: string;
  password: string;
  user_metadata: Record<string, unknown>;
}

interface Filter {
  type: 'eq' | 'neq' | 'in' | 'is' | 'like' | 'ilike' | 'gt' | 'lte';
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
    module_installations: [],
    idempotency_keys: [],
    revoked_sessions: [],
  };

  private sequences: Record<string, number> = {};
  authUsers = new Map<string, MockAuthUserRecord>();
  tokens = new Map<string, { uid: string; expiresAt: number }>();

  private nextId(table: string): number | string {
    if (table === 'background_jobs') {
      return crypto.randomUUID();
    }
    const next = (this.sequences[table] ?? 0) + 1;
    this.sequences[table] = next;
    return next;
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
      user_metadata: { full_name: fullName },
    };
    this.authUsers.set(uid, record);
    return { uid, token: this.issueJwtToken(uid) };
  }

  auth = {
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
        const user: MockAuthUserRecord = {
          id: uid,
          email: normalized,
          password: params.password,
          user_metadata: params.user_metadata ?? {},
        };
        this.authUsers.set(uid, user);
        return { data: { user: { id: uid, email: normalized, user_metadata: user.user_metadata } }, error: null };
      },
      updateUserById: async (uid: string, attrs: { user_metadata?: Record<string, unknown>; password?: string }) => {
        const existing = this.authUsers.get(uid);
        if (!existing) return { data: { user: null }, error: { message: 'User not found' } };
        if (attrs.user_metadata) existing.user_metadata = { ...existing.user_metadata, ...attrs.user_metadata };
        if (attrs.password) existing.password = attrs.password;
        return { data: { user: existing }, error: null };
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

  lte(col: string, val: unknown) {
    this.filters.push({ type: 'lte', col, val });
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
        if (String(rv ?? '') <= String(f.val)) return false;
      } else if (f.type === 'lte') {
        if (String(rv ?? '') > String(f.val)) return false;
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
