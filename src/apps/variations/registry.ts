export interface VariationFieldSpec {
  key: string;
  label: string;
  type: 'text' | 'number' | 'select' | 'date';
  placeholder?: string;
  options?: string[];
  required?: boolean;
}

export interface VariationDescriptor {
  moduleKey: string;
  appName: string;
  domainSummary: string;
  recordNoun: string;
  statuses: string[];
  supportsPipelineBoard?: boolean;
  boardLabel?: string;
  recommendedPermissions: string[];
  sampleTitlePlaceholder: string;
  fields: VariationFieldSpec[];
  isCustomModule?: boolean;
}

export interface TenantQuotas {
  maxMembers: number;
  maxRecords: number;
  maxApiKeys: number;
}

export const DEFAULT_TENANT_QUOTAS: TenantQuotas = {
  maxMembers: 25,
  maxRecords: 500,
  maxApiKeys: 10,
};

export function resolveTenantQuotas(settingsJson?: Record<string, unknown> | null): TenantQuotas {
  const raw =
    settingsJson?.quotas && typeof settingsJson.quotas === 'object'
      ? (settingsJson.quotas as Record<string, unknown>)
      : {};
  const clamp = (val: unknown, fallback: number, min: number, max: number) => {
    const num = Number(val);
    if (!Number.isInteger(num) || num < min || num > max) return fallback;
    return num;
  };
  return {
    maxMembers: clamp(raw.maxMembers, DEFAULT_TENANT_QUOTAS.maxMembers, 1, 5000),
    maxRecords: clamp(raw.maxRecords, DEFAULT_TENANT_QUOTAS.maxRecords, 1, 100000),
    maxApiKeys: clamp(raw.maxApiKeys, DEFAULT_TENANT_QUOTAS.maxApiKeys, 1, 500),
  };
}

export const VARIATION_CATALOG: VariationDescriptor[] = [
  {
    moduleKey: 'core.records',
    appName: 'Core Foundation',
    domainSummary: 'Domain-neutral baseline entities scoped strictly by organization ID.',
    recordNoun: 'Record',
    statuses: ['open', 'active', 'archived'],
    recommendedPermissions: ['records.read', 'records.write'],
    sampleTitlePlaceholder: 'Baseline tenant record title',
    fields: [
      {
        key: 'referenceCode',
        label: 'Reference Code',
        type: 'text',
        placeholder: 'REF-1001',
      },
      {
        key: 'priority',
        label: 'Priority',
        type: 'select',
        options: ['normal', 'high', 'urgent'],
      },
    ],
  },
  {
    moduleKey: 'variation.leadflow',
    appName: 'LeadFlow Variation',
    domainSummary:
      'Independent HVAC & plumbing lead pipeline built on ForgeCore without modifying core.',
    recordNoun: 'Lead',
    statuses: ['new', 'qualified', 'estimate_sent', 'won', 'lost'],
    supportsPipelineBoard: true,
    boardLabel: 'Pipeline Board',
    recommendedPermissions: ['leads.read', 'leads.create', 'leads.assign', 'leads.estimate', 'leads.close'],
    sampleTitlePlaceholder: 'Commercial rooftop HVAC retrofit — Oakridge',
    fields: [
      {
        key: 'serviceType',
        label: 'Service Type',
        type: 'select',
        options: ['HVAC Install', 'Duct Repair', 'Chiller Maintenance', 'Commercial Plumbing'],
      },
      {
        key: 'estimatedValue',
        label: 'Estimated Value ($)',
        type: 'number',
        placeholder: '12500',
      },
      {
        key: 'source',
        label: 'Lead Source',
        type: 'select',
        options: ['Website', 'Referral', 'Inbound Call', 'Partner'],
      },
      {
        key: 'assigneeEmail',
        label: 'Assigned Estimator',
        type: 'text',
        placeholder: 'estimator@company.com',
      },
    ],
  },
  {
    moduleKey: 'variation.hrflow',
    appName: 'HRFlow Variation',
    domainSummary:
      'Independent HR onboarding & leave approval module consuming ForgeCore tenancy and RBAC.',
    recordNoun: 'HR Request',
    statuses: ['submitted', 'manager_review', 'approved', 'rejected', 'completed'],
    supportsPipelineBoard: true,
    boardLabel: 'HR Operations Board',
    recommendedPermissions: ['employees.read', 'employees.write', 'leave.request', 'leave.approve', 'attendance.record'],
    sampleTitlePlaceholder: 'Annual leave request — Priya M.',
    fields: [
      {
        key: 'department',
        label: 'Department',
        type: 'select',
        options: ['Engineering', 'Operations', 'Sales', 'Finance'],
      },
      {
        key: 'requestType',
        label: 'Request Type',
        type: 'select',
        options: ['Annual Leave', 'Onboarding', 'Remote Work', 'Equipment'],
      },
      {
        key: 'effectiveDate',
        label: 'Effective Date',
        type: 'date',
      },
    ],
  },
  {
    moduleKey: 'variation.artcraft',
    appName: 'ArtCraft Creative Studio',
    domainSummary:
      'Independent creative studio briefs, asset specs, and client proofing workflow built on ForgeCore.',
    recordNoun: 'Studio Project',
    statuses: ['concept', 'sketch', 'in_production', 'client_review', 'approved', 'archived'],
    supportsPipelineBoard: true,
    boardLabel: 'Creative Studio Board',
    recommendedPermissions: ['artcraft.read', 'artcraft.create', 'artcraft.review', 'artcraft.publish'],
    sampleTitlePlaceholder: 'Key visual & packaging suite — Solstice Coffee',
    fields: [
      {
        key: 'medium',
        label: 'Creative Medium',
        type: 'select',
        options: [
          'Brand Identity',
          'Digital Illustration',
          '3D & Motion',
          'Print Packaging',
          'Editorial Layout',
        ],
      },
      {
        key: 'dimensions',
        label: 'Asset Dimensions / Spec',
        type: 'text',
        placeholder: '1920x1080px / CMYK 300dpi',
      },
      {
        key: 'clientEmail',
        label: 'Client Proofing Contact',
        type: 'text',
        placeholder: 'creative-director@client.com',
      },
      {
        key: 'paletteNotes',
        label: 'Palette & Art Direction Notes',
        type: 'text',
        placeholder: 'Terracotta #C2410C, Bone #FAFAF9, Charcoal #18181B',
      },
      {
        key: 'targetDelivery',
        label: 'Target Delivery Date',
        type: 'date',
      },
    ],
  },
];

export function extractCustomFieldsFromConfig(
  configJson?: Record<string, unknown> | null,
): VariationFieldSpec[] {
  const raw = configJson?.customFields;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
    .map((f) => {
      const typeVal = String(f.type);
      const type: VariationFieldSpec['type'] =
        typeVal === 'number' || typeVal === 'select' || typeVal === 'date' ? typeVal : 'text';
      return {
        key: String(f.key ?? ''),
        label: String(f.label ?? ''),
        type,
        placeholder: typeof f.placeholder === 'string' ? f.placeholder : undefined,
        options: Array.isArray(f.options) ? f.options.map((o) => String(o)) : undefined,
      };
    })
    .filter((f) => f.key.length > 0 && f.label.length > 0);
}

export function mergeVariationCatalog(
  modules: { moduleKey: string; configJson?: Record<string, unknown> }[],
): VariationDescriptor[] {
  const modMap = new Map(modules.map((m) => [m.moduleKey, m.configJson ?? {}]));
  const result: VariationDescriptor[] = [];

  for (const base of VARIATION_CATALOG) {
    const cfg = modMap.get(base.moduleKey);
    const customDesc =
      cfg?.customDescriptor && typeof cfg.customDescriptor === 'object'
        ? (cfg.customDescriptor as Record<string, unknown>)
        : null;
    const customStatuses = Array.isArray(customDesc?.statuses)
      ? customDesc.statuses.map((s) => String(s).trim()).filter(Boolean)
      : [];

    result.push({
      ...base,
      supportsPipelineBoard:
        typeof customDesc?.supportsPipelineBoard === 'boolean'
          ? customDesc.supportsPipelineBoard
          : base.supportsPipelineBoard,
      boardLabel:
        typeof customDesc?.boardLabel === 'string' && customDesc.boardLabel.trim()
          ? customDesc.boardLabel.trim()
          : base.boardLabel,
      statuses: customStatuses.length >= 2 ? customStatuses : base.statuses,
      fields: base.fields,
    });
  }

  const builtInKeys = new Set(VARIATION_CATALOG.map((v) => v.moduleKey));
  for (const mod of modules) {
    if (builtInKeys.has(mod.moduleKey)) continue;
    const cfg = mod.configJson ?? {};
    const customDesc =
      cfg.customDescriptor && typeof cfg.customDescriptor === 'object'
        ? (cfg.customDescriptor as Record<string, unknown>)
        : null;
    if (!customDesc) continue;

    const appName =
      typeof customDesc.appName === 'string' && customDesc.appName.trim()
        ? customDesc.appName.trim()
        : mod.moduleKey;
    const recordNoun =
      typeof customDesc.recordNoun === 'string' && customDesc.recordNoun.trim()
        ? customDesc.recordNoun.trim()
        : 'Item';
    const statuses = Array.isArray(customDesc.statuses)
      ? customDesc.statuses.map((s) => String(s).trim()).filter(Boolean)
      : [];

    result.push({
      moduleKey: mod.moduleKey,
      appName,
      domainSummary:
        typeof customDesc.domainSummary === 'string' && customDesc.domainSummary.trim()
          ? customDesc.domainSummary.trim()
          : 'Tenant-defined variation module running on ForgeCore.',
      recordNoun,
      statuses: statuses.length >= 2 ? statuses : ['open', 'in_progress', 'done'],
      supportsPipelineBoard: Boolean(customDesc.supportsPipelineBoard),
      boardLabel:
        typeof customDesc.boardLabel === 'string' && customDesc.boardLabel.trim()
          ? customDesc.boardLabel.trim()
          : `${appName} Board`,
      recommendedPermissions: ['records.read', 'records.write'],
      sampleTitlePlaceholder: `New ${recordNoun.toLowerCase()} title`,
      fields: extractCustomFieldsFromConfig(cfg),
      isCustomModule: true,
    });
  }

  return result;
}
