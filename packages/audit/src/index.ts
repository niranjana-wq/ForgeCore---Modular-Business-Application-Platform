export interface AuditRecordInput {
  organizationId: number;
  actorUserId?: number | null;
  actorEmail: string;
  action: string;
  resourceType: string;
  resourceId: string;
  correlationId: string;
  metadata?: Record<string, unknown>;
}

export interface AuditRecord extends AuditRecordInput {
  id: number;
  createdAt: string;
  metadata: Record<string, unknown>;
}

export interface AuditWriter {
  record(entry: AuditRecordInput): Promise<void>;
}

const SENSITIVE_KEYS = [
  'password',
  'secret',
  'token',
  'apikey',
  'api_key',
  'authorization',
  'credential',
  'service_role',
  'ssn',
  'credit_card',
];

export function redactAuditMetadata(input: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    const lower = k.toLowerCase();
    if (SENSITIVE_KEYS.some((frag) => lower.includes(frag))) {
      clean[k] = '[REDACTED]';
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      clean[k] = redactAuditMetadata(v as Record<string, unknown>);
    } else {
      clean[k] = v;
    }
  }
  return clean;
}

/**
 * Append-only in-memory audit store for unit tests and local verification.
 * Ordinary users cannot update or delete records.
 */
export class InMemoryAuditStore implements AuditWriter {
  private readonly records: AuditRecord[] = [];
  private seq = 1;

  async record(entry: AuditRecordInput): Promise<void> {
    this.records.push({
      ...entry,
      id: this.seq++,
      metadata: redactAuditMetadata(entry.metadata ?? {}),
      createdAt: new Date().toISOString(),
    });
  }

  queryByOrganization(
    organizationId: number,
    options?: { action?: string; resourceType?: string; limit?: number; offset?: number },
  ): { items: AuditRecord[]; total: number } {
    let filtered = this.records.filter((r) => r.organizationId === organizationId);
    if (options?.action) filtered = filtered.filter((r) => r.action === options.action);
    if (options?.resourceType) filtered = filtered.filter((r) => r.resourceType === options.resourceType);
    const total = filtered.length;
    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? 50;
    return {
      items: filtered.slice().reverse().slice(offset, offset + limit),
      total,
    };
  }
}
