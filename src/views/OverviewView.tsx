import React, { useState } from 'react';
import { ArrowRight, Plus, ShieldCheck, X } from 'lucide-react';
import {
  Button,
  Input,
  MetricStrip,
  SectionHeader,
  Select,
  StatusLabel,
  Surface,
} from '../packages/forgecore-ui/index.tsx';
import type {
  AuditLogEntry,
  MembershipSummary,
  OutboxEventEntry,
  TenantModule,
  TenantRecord,
} from '../packages/forgecore-api-client/index.ts';
import { resolveTenantQuotas } from '../apps/variations/registry.ts';

interface OverviewViewProps {
  activeMembership: MembershipSummary;
  membersCount: number;
  apiKeysCount: number;
  modules: TenantModule[];
  records: TenantRecord[];
  outbox: OutboxEventEntry[];
  auditLogs: AuditLogEntry[];
  onCreateOrganization: (name: string, appProfile: string) => Promise<boolean>;
  onNavigate: (section: string) => void;
}

const CAPABILITY_GROUPS = [
  {
    group: 'Identity & Tenancy',
    items: [
      { name: 'Authentication & User Sync', detail: 'Token validation · Atomic user mapping' },
      { name: 'Organizations & Memberships', detail: 'Multi-org switching · Active/Suspended' },
      { name: 'Authorization & RBAC', detail: 'Custom roles · App-defined permissions' },
      { name: 'Tenant Isolation', detail: 'Server-validated X-Organization-Id header' },
    ],
  },
  {
    group: 'Reliability & Packages',
    items: [
      { name: 'Transactional Outbox', detail: 'At-least-once dispatch · Retries & backoff' },
      { name: 'Audit Infrastructure', detail: 'Append-only log · Correlation ID · Redaction' },
      { name: 'Notifications & Integrations', detail: 'In-app/Email channels · Endpoint adapters' },
      { name: 'Frontend Foundation SDK', detail: '@forgecore/ui · @forgecore/app-shell · @forgecore/api-client' },
    ],
  },
];

export const OverviewView: React.FC<OverviewViewProps> = ({
  activeMembership,
  membersCount,
  apiKeysCount,
  modules,
  records,
  outbox,
  auditLogs,
  onCreateOrganization,
  onNavigate,
}) => {
  const [showCreateOrg, setShowCreateOrg] = useState(false);
  const [orgName, setOrgName] = useState('');
  const [appProfile, setAppProfile] = useState('core');
  const [submitting, setSubmitting] = useState(false);

  const quotas = resolveTenantQuotas(activeMembership.settingsJson);
  const enabledModulesCount = modules.filter((m) => m.enabled).length;
  const pendingOutboxCount = outbox.filter(
    (e) => e.status === 'pending' || e.status === 'failed',
  ).length;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!orgName.trim()) return;
    setSubmitting(true);
    try {
      const created = await onCreateOrganization(orgName.trim(), appProfile);
      if (created) {
        setOrgName('');
        setShowCreateOrg(false);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      <SectionHeader
        title={activeMembership.organizationName}
        description={`Tenant profile: ${activeMembership.appProfile} · Slug: ${activeMembership.organizationSlug}`}
        action={
          <div className="flex items-center gap-2">
            <Button variant="secondary" onClick={() => setShowCreateOrg((v) => !v)}>
              {showCreateOrg ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
              {showCreateOrg ? 'Cancel' : 'New Organization'}
            </Button>
            <Button variant="primary" onClick={() => onNavigate('security')}>
              <ShieldCheck className="h-4 w-4" />
              Security Gate
            </Button>
          </div>
        }
      />

      {showCreateOrg && (
        <Surface>
          <form onSubmit={handleCreate} className="grid grid-cols-1 items-end gap-3 sm:grid-cols-12">
            <div className="space-y-1 sm:col-span-5">
              <label htmlFor="new-org-name" className="text-xs font-medium text-[var(--fc-muted)]">
                Organization Name
              </label>
              <Input
                id="new-org-name"
                value={orgName}
                onChange={(e) => setOrgName(e.target.value)}
                placeholder="e.g. Acme Field Services"
                required
              />
            </div>
            <div className="space-y-1 sm:col-span-4">
              <label
                htmlFor="new-org-profile"
                className="text-xs font-medium text-[var(--fc-muted)]"
              >
                Application Profile
              </label>
              <Select
                id="new-org-profile"
                value={appProfile}
                onChange={(e) => setAppProfile(e.target.value)}
                className="w-full"
              >
                <option value="core">Core Foundation (Neutral)</option>
                <option value="leadflow">LeadFlow Variation (Leads)</option>
                <option value="hrflow">HRFlow Variation (HR & Leave)</option>
                <option value="artcraft">ArtCraft Studio (Creative)</option>
              </Select>
            </div>
            <div className="sm:col-span-3">
              <Button type="submit" variant="accent" className="w-full" disabled={submitting}>
                {submitting ? 'Provisioning...' : 'Provision Tenant'}
              </Button>
            </div>
          </form>
        </Surface>
      )}

      {/* Unified Horizontal Metric Bar */}
      <MetricStrip
        items={[
          {
            label: 'Tenant Members',
            value: `${membersCount} / ${quotas.maxMembers}`,
            hint: 'Active & invited quota',
            actionLabel: 'Manage',
            onAction: () => onNavigate('organizations'),
          },
          {
            label: 'Variation Modules',
            value: `${enabledModulesCount} / ${modules.length}`,
            hint: `${records.length} / ${quotas.maxRecords} records`,
            actionLabel: 'Open',
            onAction: () => onNavigate('records'),
          },
          {
            label: 'Outbox & API Keys',
            value: `${pendingOutboxCount} / ${apiKeysCount}`,
            hint: `Pending outbox · ${apiKeysCount}/${quotas.maxApiKeys} keys`,
            actionLabel: 'Inspect',
            onAction: () => onNavigate('outbox'),
          },
          {
            label: 'Audit Trail',
            value: auditLogs.length,
            hint: 'Append-only receipts',
            actionLabel: 'Review',
            onAction: () => onNavigate('security'),
          },
        ]}
      />

      {/* Split Workspace Content */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <Surface className="space-y-5 lg:col-span-7">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-base font-semibold text-[var(--fc-text)]">
              Core Platform Capabilities
            </h2>
            <span className="text-xs text-[var(--fc-muted)]">Reusable infrastructure</span>
          </div>

          <div className="space-y-5">
            {CAPABILITY_GROUPS.map((grp) => (
              <div key={grp.group} className="space-y-2">
                <div className="text-xs font-semibold text-[var(--fc-muted)]">{grp.group}</div>
                <div className="divide-y divide-[var(--fc-border)] rounded-lg border border-[var(--fc-border)]">
                  {grp.items.map((item) => (
                    <div
                      key={item.name}
                      className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm"
                    >
                      <div>
                        <div className="font-medium text-[var(--fc-text)]">{item.name}</div>
                        <div className="text-xs text-[var(--fc-muted)]">{item.detail}</div>
                      </div>
                      <StatusLabel tone="success" label="Ready" />
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </Surface>

        <Surface className="flex flex-col justify-between space-y-4 lg:col-span-5">
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-base font-semibold text-[var(--fc-text)]">
                Recent Audit Activity
              </h2>
              <button
                type="button"
                onClick={() => onNavigate('security')}
                className="inline-flex items-center gap-1 text-xs font-medium text-[var(--fc-primary)] hover:underline"
              >
                All logs
                <ArrowRight className="h-3 w-3" />
              </button>
            </div>

            <div className="divide-y divide-[var(--fc-border)]">
              {auditLogs.slice(0, 6).map((entry) => (
                <div key={entry.id} className="py-2.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-mono font-medium text-[var(--fc-text)]">
                      {entry.action}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--fc-muted)]">
                      {new Date(entry.createdAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>
                  <div className="mt-0.5 truncate text-xs text-[var(--fc-muted)]">
                    {entry.actorEmail} · {entry.resourceType} #{entry.resourceId}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="border-t border-[var(--fc-border)] pt-3">
            <button
              type="button"
              onClick={() => onNavigate('records')}
              className="flex w-full items-center justify-between rounded-lg bg-[var(--fc-surface-subtle)] px-3.5 py-2.5 text-xs font-medium text-[var(--fc-text)] hover:bg-[var(--fc-border)]/50 transition-colors"
            >
              <span>Launch LeadFlow or HRFlow variation</span>
              <ArrowRight className="h-3.5 w-3.5 text-[var(--fc-primary)]" />
            </button>
          </div>
        </Surface>
      </div>
    </div>
  );
};
