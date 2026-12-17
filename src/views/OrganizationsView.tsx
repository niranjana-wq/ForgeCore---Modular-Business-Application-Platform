import React, { useState } from 'react';
import { Settings2, Trash2, UserPlus, X } from 'lucide-react';
import {
  Button,
  Input,
  SectionHeader,
  Select,
  StatusLabel,
  Surface,
} from '../packages/forgecore-ui/index.tsx';
import type {
  MembershipSummary,
  OrganizationMember,
  RoleDefinition,
} from '../packages/forgecore-api-client/index.ts';
import { resolveTenantQuotas, type TenantQuotas } from '../apps/variations/registry.ts';

interface OrganizationsViewProps {
  activeMembership: MembershipSummary;
  members: OrganizationMember[];
  roles: RoleDefinition[];
  onUpdateOrg: (name: string, appProfile: string, quotas: TenantQuotas) => Promise<void>;
  onInviteMember: (email: string, displayName: string, roleId?: number) => Promise<boolean>;
  onChangeMemberStatus: (
    membershipId: number,
    status: 'active' | 'invited' | 'suspended',
  ) => Promise<void>;
  onChangeMemberRole: (membershipId: number, roleId: number) => Promise<void>;
  onRemoveMember: (membershipId: number) => Promise<void>;
}

export const OrganizationsView: React.FC<OrganizationsViewProps> = ({
  activeMembership,
  members,
  roles,
  onUpdateOrg,
  onInviteMember,
  onChangeMemberStatus,
  onChangeMemberRole,
  onRemoveMember,
}) => {
  const [panel, setPanel] = useState<'none' | 'invite' | 'settings'>('none');
  const [confirmRemoveId, setConfirmRemoveId] = useState<number | null>(null);
  const [removingId, setRemovingId] = useState<number | null>(null);
  const initialQuotas = resolveTenantQuotas(activeMembership.settingsJson);
  const [orgName, setOrgName] = useState(activeMembership.organizationName);
  const [appProfile, setAppProfile] = useState(activeMembership.appProfile);
  const [maxMembers, setMaxMembers] = useState(String(initialQuotas.maxMembers));
  const [maxRecords, setMaxRecords] = useState(String(initialQuotas.maxRecords));
  const [maxApiKeys, setMaxApiKeys] = useState(String(initialQuotas.maxApiKeys));
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [roleId, setRoleId] = useState<number>(0);
  const [savingOrg, setSavingOrg] = useState(false);
  const [inviting, setInviting] = useState(false);

  const selectedInviteRoleId =
    roleId || roles.find((r) => r.key === 'operator')?.id || roles[0]?.id || 0;

  const activeOwnerCount = members.filter(
    (m) => m.status === 'active' && m.roles.some((r) => r.key === 'owner'),
  ).length;

  const handleOrgSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!orgName.trim()) return;
    setSavingOrg(true);
    try {
      await onUpdateOrg(orgName.trim(), appProfile, {
        maxMembers: Math.max(1, Number(maxMembers) || 25),
        maxRecords: Math.max(1, Number(maxRecords) || 500),
        maxApiKeys: Math.max(1, Number(maxApiKeys) || 10),
      });
      setPanel('none');
    } finally {
      setSavingOrg(false);
    }
  };

  const handleInviteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteEmail.trim()) return;
    setInviting(true);
    try {
      const ok = await onInviteMember(
        inviteEmail.trim(),
        inviteName.trim(),
        selectedInviteRoleId || undefined,
      );
      if (ok) {
        setInviteEmail('');
        setInviteName('');
        setPanel('none');
      }
    } finally {
      setInviting(false);
    }
  };

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Organizations & Memberships"
        description={`Slug: ${activeMembership.organizationSlug} · Profile: ${activeMembership.appProfile}`}
        action={
          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              onClick={() => setPanel((p) => (p === 'settings' ? 'none' : 'settings'))}
            >
              <Settings2 className="h-4 w-4" />
              Tenant Settings
            </Button>
            <Button
              variant="primary"
              onClick={() => setPanel((p) => (p === 'invite' ? 'none' : 'invite'))}
            >
              {panel === 'invite' ? <X className="h-4 w-4" /> : <UserPlus className="h-4 w-4" />}
              {panel === 'invite' ? 'Close' : 'Invite Member'}
            </Button>
          </div>
        }
      />

      {panel === 'settings' && (
        <Surface>
          <form onSubmit={handleOrgSubmit} className="space-y-4">
            <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-12">
              <div className="space-y-1 sm:col-span-6">
                <label htmlFor="edit-org-name" className="text-xs font-medium text-[var(--fc-muted)]">
                  Organization Name
                </label>
                <Input
                  id="edit-org-name"
                  value={orgName}
                  onChange={(e) => setOrgName(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1 sm:col-span-6">
                <label
                  htmlFor="edit-org-profile"
                  className="text-xs font-medium text-[var(--fc-muted)]"
                >
                  Application Profile
                </label>
                <Select
                  id="edit-org-profile"
                  value={appProfile}
                  onChange={(e) => setAppProfile(e.target.value)}
                  className="w-full"
                >
                  <option value="core">Core Foundation</option>
                  <option value="leadflow">LeadFlow</option>
                  <option value="hrflow">HRFlow</option>
                  <option value="artcraft">ArtCraft Studio</option>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-12">
              <div className="space-y-1 sm:col-span-3">
                <label htmlFor="quota-members" className="text-xs font-medium text-[var(--fc-muted)]">
                  Max Members Quota
                </label>
                <Input
                  id="quota-members"
                  type="number"
                  min={1}
                  max={5000}
                  value={maxMembers}
                  onChange={(e) => setMaxMembers(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1 sm:col-span-3">
                <label htmlFor="quota-records" className="text-xs font-medium text-[var(--fc-muted)]">
                  Max Records Quota
                </label>
                <Input
                  id="quota-records"
                  type="number"
                  min={1}
                  max={100000}
                  value={maxRecords}
                  onChange={(e) => setMaxRecords(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1 sm:col-span-3">
                <label htmlFor="quota-keys" className="text-xs font-medium text-[var(--fc-muted)]">
                  Max API Keys Quota
                </label>
                <Input
                  id="quota-keys"
                  type="number"
                  min={1}
                  max={500}
                  value={maxApiKeys}
                  onChange={(e) => setMaxApiKeys(e.target.value)}
                  required
                />
              </div>
              <div className="sm:col-span-3">
                <Button type="submit" variant="accent" className="w-full" disabled={savingOrg}>
                  {savingOrg ? 'Saving...' : 'Save Settings'}
                </Button>
              </div>
            </div>
          </form>
        </Surface>
      )}

      {panel === 'invite' && (
        <Surface>
          <form onSubmit={handleInviteSubmit} className="grid grid-cols-1 items-end gap-3 sm:grid-cols-12">
            <div className="space-y-1 sm:col-span-4">
              <label htmlFor="invite-email" className="text-xs font-medium text-[var(--fc-muted)]">
                Email Address
              </label>
              <Input
                id="invite-email"
                type="email"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                placeholder="colleague@company.com"
                required
              />
            </div>
            <div className="space-y-1 sm:col-span-3">
              <label htmlFor="invite-name" className="text-xs font-medium text-[var(--fc-muted)]">
                Display Name
              </label>
              <Input
                id="invite-name"
                value={inviteName}
                onChange={(e) => setInviteName(e.target.value)}
                placeholder="Optional"
              />
            </div>
            <div className="space-y-1 sm:col-span-3">
              <label htmlFor="invite-role" className="text-xs font-medium text-[var(--fc-muted)]">
                Role
              </label>
              <Select
                id="invite-role"
                value={selectedInviteRoleId}
                onChange={(e) => setRoleId(Number(e.target.value))}
                className="w-full"
              >
                {roles.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </Select>
            </div>
            <div className="sm:col-span-2">
              <Button type="submit" variant="accent" className="w-full" disabled={inviting}>
                {inviting ? 'Sending...' : 'Send Invite'}
              </Button>
            </div>
          </form>
        </Surface>
      )}

      <Surface className="overflow-hidden p-0">
        <div className="flex items-center justify-between border-b border-[var(--fc-border)] px-5 py-3.5">
          <h2 className="font-display text-base font-semibold text-[var(--fc-text)]">
            Memberships ({members.length})
          </h2>
          <span className="text-xs text-[var(--fc-muted)]">
            Suspended members are blocked server-side
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-[var(--fc-border)] bg-[var(--fc-surface-subtle)] text-xs font-medium text-[var(--fc-muted)]">
              <tr>
                <th className="px-5 py-2.5">Member</th>
                <th className="px-5 py-2.5">Assigned Roles</th>
                <th className="px-5 py-2.5">State</th>
                <th className="px-5 py-2.5 text-right">Membership Access</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--fc-border)]">
              {members.map((m) => {
                const isLastActiveOwner =
                  m.status === 'active' &&
                  m.roles.some((r) => r.key === 'owner') &&
                  activeOwnerCount <= 1;
                const isCurrentSelf = m.id === activeMembership.membershipId;

                return (
                <tr key={m.id} className="hover:bg-[var(--fc-surface-subtle)]/40">
                  <td className="px-5 py-3">
                    <div className="font-medium text-[var(--fc-text)]">{m.displayName}</div>
                    <div className="text-xs text-[var(--fc-muted)]">{m.email}</div>
                  </td>
                  <td className="px-5 py-3 text-xs text-[var(--fc-text)]">
                    <div className="space-y-1">
                      <Select
                        aria-label={`Role for ${m.email}`}
                        value={m.roles[0]?.id ?? ''}
                        disabled={isLastActiveOwner}
                        title={
                          isLastActiveOwner
                            ? 'Assign another active member the Owner role before changing the sole owner role.'
                            : undefined
                        }
                        onChange={(e) => {
                          const nextRoleId = Number(e.target.value);
                          if (nextRoleId > 0) {
                            onChangeMemberRole(m.id, nextRoleId);
                          }
                        }}
                        className="min-h-[34px] py-1 text-xs"
                      >
                        {m.roles.length === 0 && <option value="">Unassigned</option>}
                        {roles.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                      </Select>
                      {isLastActiveOwner && (
                        <div className="text-[11px] text-[var(--fc-muted)]">
                          Last active owner (protected)
                        </div>
                      )}
                      {m.roles.length > 1 && (
                        <div className="text-[11px] text-[var(--fc-muted)]">
                          +{m.roles.length - 1} additional role(s)
                        </div>
                      )}
                    </div>
                  </td>
                  <td className="px-5 py-3">
                    <StatusLabel
                      tone={
                        m.status === 'active'
                          ? 'success'
                          : m.status === 'suspended'
                            ? 'error'
                            : 'warning'
                      }
                      label={m.status}
                    />
                  </td>
                  <td className="px-5 py-3 text-right">
                    <div className="inline-flex items-center justify-end gap-2">
                      <Select
                        aria-label={`Membership status for ${m.email}`}
                        value={m.status}
                        disabled={isCurrentSelf || isLastActiveOwner}
                        title={
                          isCurrentSelf
                            ? 'Active session membership cannot be suspended by itself.'
                            : undefined
                        }
                        onChange={(e) =>
                          onChangeMemberStatus(
                            m.id,
                            e.target.value as 'active' | 'invited' | 'suspended',
                          )
                        }
                        className="min-h-[34px] py-1 text-xs"
                      >
                        <option value="active">Active</option>
                        <option value="invited">Invited</option>
                        <option value="suspended">Suspended</option>
                      </Select>
                      {m.id !== activeMembership.membershipId &&
                        (confirmRemoveId === m.id ? (
                          <div className="inline-flex items-center gap-1">
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={removingId === m.id}
                              onClick={async () => {
                                setRemovingId(m.id);
                                try {
                                  await onRemoveMember(m.id);
                                  setConfirmRemoveId(null);
                                } finally {
                                  setRemovingId(null);
                                }
                              }}
                            >
                              {removingId === m.id ? 'Removing...' : 'Confirm'}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setConfirmRemoveId(null)}
                            >
                              Cancel
                            </Button>
                          </div>
                        ) : (
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Remove ${m.email}`}
                            onClick={() => setConfirmRemoveId(m.id)}
                          >
                            <Trash2 className="h-3.5 w-3.5 text-[var(--fc-error)]" />
                          </Button>
                        ))}
                    </div>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Surface>
    </div>
  );
};
