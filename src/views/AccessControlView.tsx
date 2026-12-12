import React, { useState } from 'react';
import { KeyRound, Pencil, Plus, Trash2, X } from 'lucide-react';
import { Button, Input, SectionHeader, Surface } from '../packages/forgecore-ui/index.tsx';
import type {
  PermissionDefinition,
  RoleDefinition,
} from '../packages/forgecore-api-client/index.ts';

interface AccessControlViewProps {
  roles: RoleDefinition[];
  permissions: PermissionDefinition[];
  onCreateRole: (name: string, description: string, permissionIds: number[]) => Promise<void>;
  onUpdateRole: (
    roleId: number,
    payload: { name: string; description: string; permissionIds: number[] },
  ) => Promise<void>;
  onDeleteRole: (roleId: number) => Promise<void>;
  onRegisterPermission: (key: string, scope: string, description: string) => Promise<void>;
}

export const AccessControlView: React.FC<AccessControlViewProps> = ({
  roles,
  permissions,
  onCreateRole,
  onUpdateRole,
  onDeleteRole,
  onRegisterPermission,
}) => {
  const [panel, setPanel] = useState<'none' | 'role' | 'perm'>('none');
  const [editingRoleId, setEditingRoleId] = useState<number | null>(null);
  const [confirmDeleteRoleId, setConfirmDeleteRoleId] = useState<number | null>(null);
  const [roleName, setRoleName] = useState('');
  const [roleDesc, setRoleDesc] = useState('');
  const [selectedPermIds, setSelectedPermIds] = useState<number[]>([]);
  const [permKey, setPermKey] = useState('');
  const [permScope, setPermScope] = useState('custom');
  const [permDesc, setPermDesc] = useState('');
  const [busyRole, setBusyRole] = useState(false);
  const [busyPerm, setBusyPerm] = useState(false);

  const togglePerm = (id: number) => {
    setSelectedPermIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const resetRoleForm = () => {
    setEditingRoleId(null);
    setRoleName('');
    setRoleDesc('');
    setSelectedPermIds([]);
    setPanel('none');
  };

  const startEditRole = (role: RoleDefinition) => {
    setEditingRoleId(role.id);
    setRoleName(role.name);
    setRoleDesc(role.description);
    setSelectedPermIds(role.permissions.map((p) => p.id));
    setConfirmDeleteRoleId(null);
    setPanel('role');
  };

  const handleRoleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!roleName.trim()) return;
    setBusyRole(true);
    try {
      if (editingRoleId) {
        await onUpdateRole(editingRoleId, {
          name: roleName.trim(),
          description: roleDesc.trim(),
          permissionIds: selectedPermIds,
        });
      } else {
        await onCreateRole(roleName.trim(), roleDesc.trim(), selectedPermIds);
      }
      resetRoleForm();
    } finally {
      setBusyRole(false);
    }
  };

  const handlePermSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!permKey.trim()) return;
    setBusyPerm(true);
    try {
      await onRegisterPermission(permKey.trim(), permScope.trim() || 'custom', permDesc.trim());
      setPermKey('');
      setPermDesc('');
      setPanel('none');
    } finally {
      setBusyPerm(false);
    }
  };

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Roles & Permissions"
        description="Core RBAC infrastructure paired with an extensible catalog where consuming applications register domain permissions."
        action={
          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                setEditingRoleId(null);
                setPanel((p) => (p === 'perm' ? 'none' : 'perm'));
              }}
            >
              <KeyRound className="h-4 w-4" />
              Register Permission
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                if (panel === 'role') {
                  resetRoleForm();
                } else {
                  setEditingRoleId(null);
                  setRoleName('');
                  setRoleDesc('');
                  setSelectedPermIds([]);
                  setPanel('role');
                }
              }}
            >
              {panel === 'role' ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
              {panel === 'role' ? 'Close' : 'New Role'}
            </Button>
          </div>
        }
      />

      {panel === 'role' && (
        <Surface>
          <form onSubmit={handleRoleSubmit} className="space-y-4">
            <div className="flex items-center justify-between">
              <div className="text-sm font-semibold text-[var(--fc-text)]">
                {editingRoleId ? 'Edit Organization Role' : 'Create Organization Role'}
              </div>
              {editingRoleId && (
                <button
                  type="button"
                  onClick={resetRoleForm}
                  className="text-xs font-medium text-[var(--fc-muted)] hover:text-[var(--fc-text)]"
                >
                  Cancel editing
                </button>
              )}
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor="role-name" className="text-xs font-medium text-[var(--fc-muted)]">
                  Role Name
                </label>
                <Input
                  id="role-name"
                  value={roleName}
                  onChange={(e) => setRoleName(e.target.value)}
                  placeholder="e.g. Dispatch Manager"
                  required
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="role-desc" className="text-xs font-medium text-[var(--fc-muted)]">
                  Description
                </label>
                <Input
                  id="role-desc"
                  value={roleDesc}
                  onChange={(e) => setRoleDesc(e.target.value)}
                  placeholder="Scope of responsibility"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-xs font-medium text-[var(--fc-muted)]">
                Select Permissions ({selectedPermIds.length} selected)
              </div>
              <div className="grid max-h-48 grid-cols-1 gap-1.5 overflow-y-auto rounded-lg border border-[var(--fc-border)] bg-[var(--fc-bg)] p-2.5 sm:grid-cols-2">
                {permissions.map((perm) => (
                  <label
                    key={perm.id}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1 text-xs hover:bg-[var(--fc-surface)]"
                  >
                    <span className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={selectedPermIds.includes(perm.id)}
                        onChange={() => togglePerm(perm.id)}
                      />
                      <span className="font-mono text-[var(--fc-text)]">{perm.key}</span>
                    </span>
                    <span className="text-[var(--fc-muted)]">{perm.scope}</span>
                  </label>
                ))}
              </div>
            </div>

            <Button type="submit" variant="accent" disabled={busyRole}>
              {busyRole
                ? editingRoleId
                  ? 'Saving Role...'
                  : 'Creating Role...'
                : editingRoleId
                  ? 'Save Role Changes'
                  : 'Create Role'}
            </Button>
          </form>
        </Surface>
      )}

      {panel === 'perm' && (
        <Surface>
          <form onSubmit={handlePermSubmit} className="grid grid-cols-1 items-end gap-3 sm:grid-cols-12">
            <div className="space-y-1 sm:col-span-3">
              <label htmlFor="perm-key" className="text-xs font-medium text-[var(--fc-muted)]">
                Permission Key
              </label>
              <Input
                id="perm-key"
                value={permKey}
                onChange={(e) => setPermKey(e.target.value)}
                placeholder="invoices.approve"
                required
              />
            </div>
            <div className="space-y-1 sm:col-span-3">
              <label htmlFor="perm-scope" className="text-xs font-medium text-[var(--fc-muted)]">
                App Scope
              </label>
              <Input
                id="perm-scope"
                value={permScope}
                onChange={(e) => setPermScope(e.target.value)}
                placeholder="billing"
              />
            </div>
            <div className="space-y-1 sm:col-span-4">
              <label htmlFor="perm-desc" className="text-xs font-medium text-[var(--fc-muted)]">
                Description
              </label>
              <Input
                id="perm-desc"
                value={permDesc}
                onChange={(e) => setPermDesc(e.target.value)}
                placeholder="Allows approving customer invoices"
              />
            </div>
            <div className="sm:col-span-2">
              <Button type="submit" variant="accent" className="w-full" disabled={busyPerm}>
                {busyPerm ? 'Saving...' : 'Register'}
              </Button>
            </div>
          </form>
        </Surface>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <Surface className="overflow-hidden p-0 lg:col-span-7">
          <div className="border-b border-[var(--fc-border)] px-5 py-3.5">
            <h2 className="font-display text-base font-semibold text-[var(--fc-text)]">
              Organization Roles ({roles.length})
            </h2>
          </div>
          <div className="divide-y divide-[var(--fc-border)]">
            {roles.map((role) => (
              <div key={role.id} className="px-5 py-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold text-[var(--fc-text)]">{role.name}</div>
                    <div className="font-mono text-xs text-[var(--fc-muted)]">
                      {role.key} · {role.permissions.length} perms
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`Edit ${role.name}`}
                      onClick={() => startEditRole(role)}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                      Edit
                    </Button>
                    {role.key !== 'owner' &&
                      (confirmDeleteRoleId === role.id ? (
                        <div className="inline-flex items-center gap-1">
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={async () => {
                              await onDeleteRole(role.id);
                              setConfirmDeleteRoleId(null);
                            }}
                          >
                            Confirm
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setConfirmDeleteRoleId(null)}
                          >
                            Cancel
                          </Button>
                        </div>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Delete ${role.name}`}
                          onClick={() => setConfirmDeleteRoleId(role.id)}
                        >
                          <Trash2 className="h-3.5 w-3.5 text-[var(--fc-error)]" />
                        </Button>
                      ))}
                  </div>
                </div>
                {role.description && (
                  <p className="mt-1 text-xs text-[var(--fc-muted)]">{role.description}</p>
                )}
                <div className="mt-2 font-mono text-xs leading-relaxed text-[var(--fc-muted)]">
                  {role.permissions.map((p) => p.key).join(' · ') || 'No permissions assigned'}
                </div>
              </div>
            ))}
          </div>
        </Surface>

        <Surface className="overflow-hidden p-0 lg:col-span-5">
          <div className="border-b border-[var(--fc-border)] px-5 py-3.5">
            <h2 className="font-display text-base font-semibold text-[var(--fc-text)]">
              Permission Catalog ({permissions.length})
            </h2>
          </div>
          <div className="max-h-[420px] divide-y divide-[var(--fc-border)] overflow-y-auto">
            {permissions.map((perm) => (
              <div key={perm.id} className="flex items-center justify-between gap-2 px-5 py-2.5 text-xs">
                <div>
                  <div className="font-mono font-medium text-[var(--fc-text)]">{perm.key}</div>
                  {perm.description && (
                    <div className="text-[var(--fc-muted)]">{perm.description}</div>
                  )}
                </div>
                <span className="shrink-0 text-[var(--fc-muted)]">{perm.scope}</span>
              </div>
            ))}
          </div>
        </Surface>
      </div>
    </div>
  );
};
