import React, { useMemo, useRef, useState } from 'react';
import { Check, Copy, Download, KeyRound, Plus, ShieldCheck, Trash2, Upload } from 'lucide-react';
import {
  Button,
  Input,
  SectionHeader,
  Select,
  StatusLabel,
  Surface,
} from '../packages/forgecore-ui/index.tsx';
import type {
  AuditLogEntry,
  PermissionDefinition,
  SecurityCheckResult,
  TenantApiKey,
} from '../packages/forgecore-api-client/index.ts';

interface AuditSecurityViewProps {
  auditLogs: AuditLogEntry[];
  permissions: PermissionDefinition[];
  apiKeys: TenantApiKey[];
  apiKeysMigrationRequired: boolean;
  securityResult: SecurityCheckResult | null;
  onRunSecurityCheck: () => Promise<void>;
  onExportData: (format: 'json' | 'csv') => Promise<void>;
  onImportData: (payload: { records: unknown[]; modules?: unknown[] }) => Promise<{
    recordsRestored: number;
    skippedDuplicates: number;
    modulesRestored: number;
  } | null>;
  onCreateApiKey: (payload: { name: string; permissions: string[] }) => Promise<{
    rawKey: string;
    apiKey: TenantApiKey;
  } | null>;
  onRevokeApiKey: (keyId: number) => Promise<void>;
}

const AUDIT_PAGE_SIZE = 25;

export const AuditSecurityView: React.FC<AuditSecurityViewProps> = ({
  auditLogs,
  permissions,
  apiKeys,
  apiKeysMigrationRequired,
  securityResult,
  onRunSecurityCheck,
  onExportData,
  onImportData,
  onCreateApiKey,
  onRevokeApiKey,
}) => {
  const [query, setQuery] = useState('');
  const [actionFilter, setActionFilter] = useState('all');
  const [page, setPage] = useState(1);

  const [running, setRunning] = useState(false);
  const [exporting, setExporting] = useState<'json' | 'csv' | null>(null);
  const [importing, setImporting] = useState(false);
  const [importSummary, setImportSummary] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Scoped Tenant API Key creation state
  const [showKeyForm, setShowKeyForm] = useState(false);
  const [keyName, setKeyName] = useState('');
  const [selectedPerms, setSelectedPerms] = useState<string[]>(['records.read']);
  const [creatingKey, setCreatingKey] = useState(false);
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);

  const distinctActions = useMemo(
    () => Array.from(new Set(auditLogs.map((a) => a.action))).sort(),
    [auditLogs],
  );

  const filteredLogs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return auditLogs.filter((a) => {
      if (actionFilter !== 'all' && a.action !== actionFilter) return false;
      if (!q) return true;
      return (
        a.action.toLowerCase().includes(q) ||
        a.actorEmail.toLowerCase().includes(q) ||
        a.resourceType.toLowerCase().includes(q) ||
        a.correlationId.toLowerCase().includes(q)
      );
    });
  }, [auditLogs, query, actionFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredLogs.length / AUDIT_PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedLogs = useMemo(
    () => filteredLogs.slice((safePage - 1) * AUDIT_PAGE_SIZE, safePage * AUDIT_PAGE_SIZE),
    [filteredLogs, safePage],
  );

  const handleRunCheck = async () => {
    setRunning(true);
    try {
      await onRunSecurityCheck();
    } finally {
      setRunning(false);
    }
  };

  const handleCreateKeySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!keyName.trim() || selectedPerms.length === 0) return;
    setCreatingKey(true);
    setRevealedKey(null);
    setCopiedKey(false);
    try {
      const res = await onCreateApiKey({
        name: keyName.trim(),
        permissions: selectedPerms,
      });
      if (res) {
        setRevealedKey(res.rawKey);
        setKeyName('');
        setShowKeyForm(false);
      }
    } finally {
      setCreatingKey(false);
    }
  };

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Audit Trail & Security Gate"
        description="Immutable security and activity logs scoped to the active tenant, scoped API keys, automated cross-tenant isolation checks, and backup/restore."
        action={
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={async (e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (!file) return;
                setImporting(true);
                setImportSummary(null);
                try {
                  const text = await file.text();
                  const parsed = JSON.parse(text) as { records?: unknown[]; modules?: unknown[] };
                  const res = await onImportData({
                    records: Array.isArray(parsed.records) ? parsed.records : [],
                    modules: Array.isArray(parsed.modules) ? parsed.modules : [],
                  });
                  if (res) {
                    setImportSummary(
                      `Restored ${res.recordsRestored} record(s), skipped ${res.skippedDuplicates} duplicate(s), synced ${res.modulesRestored} module(s).`,
                    );
                  }
                } catch {
                  setImportSummary('Invalid JSON backup file.');
                } finally {
                  setImporting(false);
                }
              }}
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={importing}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload className="h-3.5 w-3.5" />
              {importing ? 'Importing...' : 'Restore JSON'}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={exporting !== null}
              onClick={async () => {
                setExporting('csv');
                try {
                  await onExportData('csv');
                } finally {
                  setExporting(null);
                }
              }}
            >
              <Download className="h-3.5 w-3.5" />
              {exporting === 'csv' ? 'Exporting...' : 'Export CSV'}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={exporting !== null}
              onClick={async () => {
                setExporting('json');
                try {
                  await onExportData('json');
                } finally {
                  setExporting(null);
                }
              }}
            >
              <Download className="h-3.5 w-3.5" />
              {exporting === 'json' ? 'Exporting...' : 'Export JSON'}
            </Button>
            <Button variant="primary" onClick={handleRunCheck} disabled={running}>
              <ShieldCheck className="h-4 w-4" />
              {running ? 'Verifying...' : 'Run Isolation Checks'}
            </Button>
          </div>
        }
      />

      {importSummary && (
        <Surface className="text-xs font-medium text-[var(--fc-text)]">{importSummary}</Surface>
      )}

      {securityResult && (
        <Surface>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-display text-base font-semibold text-[var(--fc-text)]">
              Cross-Tenant & RBAC Release Gate
            </h2>
            <StatusLabel
              tone={securityResult.passed ? 'success' : 'error'}
              label={securityResult.passed ? 'All Checks Passed' : 'Failure Detected'}
            />
          </div>
          <div className="divide-y divide-[var(--fc-border)]">
            {securityResult.checks.map((chk) => (
              <div
                key={chk.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm"
              >
                <div>
                  <div className="font-medium text-[var(--fc-text)]">
                    <span className="font-mono text-xs text-[var(--fc-muted)]">{chk.id}</span> ·{' '}
                    {chk.name}
                  </div>
                  <div className="text-xs text-[var(--fc-muted)]">{chk.detail}</div>
                </div>
                <StatusLabel
                  tone={chk.passed ? 'success' : 'error'}
                  label={chk.passed ? 'Pass' : 'Fail'}
                />
              </div>
            ))}
          </div>
        </Surface>
      )}

      {/* Scoped Tenant API Keys */}
      <Surface className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-[var(--fc-primary)]" />
              <h2 className="font-display text-base font-semibold text-[var(--fc-text)]">
                Scoped Tenant API Keys
              </h2>
            </div>
            <p className="text-xs text-[var(--fc-muted)]">
              Issue SHA-256 hashed Bearer tokens scoped strictly to this organization and selected permissions.
            </p>
          </div>
          {!apiKeysMigrationRequired && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setShowKeyForm((v) => !v)}
            >
              <Plus className="h-3.5 w-3.5" />
              {showKeyForm ? 'Cancel' : 'New API Key'}
            </Button>
          )}
        </div>

        {apiKeysMigrationRequired ? (
          <div className="rounded-lg border border-dashed border-[var(--fc-border)] px-4 py-3 text-xs text-[var(--fc-muted)]">
            Run <span className="font-mono text-[var(--fc-text)]">supabase/migrations/002_api_keys.sql</span> in your Supabase SQL Editor to enable scoped tenant API keys.
          </div>
        ) : (
          <>
            {revealedKey && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--fc-primary)]/40 bg-[var(--fc-primary)]/10 px-4 py-3 text-xs">
                <div className="space-y-1">
                  <div className="font-semibold text-[var(--fc-text)]">
                    Copy this API key now — it will not be displayed again
                  </div>
                  <div className="font-mono text-[var(--fc-text)] select-all break-all">
                    {revealedKey}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    navigator.clipboard?.writeText(revealedKey);
                    setCopiedKey(true);
                  }}
                >
                  {copiedKey ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedKey ? 'Copied' : 'Copy'}
                </Button>
              </div>
            )}

            {showKeyForm && (
              <form onSubmit={handleCreateKeySubmit} className="space-y-3 rounded-lg border border-[var(--fc-border)] p-4">
                <div className="space-y-1">
                  <label htmlFor="api-key-name" className="text-xs font-medium text-[var(--fc-muted)]">
                    Key Label
                  </label>
                  <Input
                    id="api-key-name"
                    value={keyName}
                    onChange={(e) => setKeyName(e.target.value)}
                    placeholder="e.g. Zapier CRM Sync"
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-[var(--fc-muted)]">
                    Granted Permissions ({selectedPerms.length} selected)
                  </div>
                  <div className="grid max-h-36 grid-cols-1 gap-1.5 overflow-y-auto rounded-lg border border-[var(--fc-border)] bg-[var(--fc-bg)] p-2.5 sm:grid-cols-3">
                    {permissions.map((perm) => (
                      <label
                        key={perm.id}
                        className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-xs hover:bg-[var(--fc-surface)]"
                      >
                        <input
                          type="checkbox"
                          checked={selectedPerms.includes(perm.key)}
                          onChange={() =>
                            setSelectedPerms((prev) =>
                              prev.includes(perm.key)
                                ? prev.filter((k) => k !== perm.key)
                                : [...prev, perm.key],
                            )
                          }
                        />
                        <span className="font-mono text-[var(--fc-text)]">{perm.key}</span>
                      </label>
                    ))}
                  </div>
                </div>
                <div className="flex justify-end">
                  <Button type="submit" variant="primary" size="sm" disabled={creatingKey}>
                    {creatingKey ? 'Issuing...' : 'Issue API Key'}
                  </Button>
                </div>
              </form>
            )}

            {apiKeys.length === 0 ? (
              <div className="text-xs text-[var(--fc-muted)]">
                No scoped API keys issued for this organization yet.
              </div>
            ) : (
              <div className="divide-y divide-[var(--fc-border)] rounded-lg border border-[var(--fc-border)]">
                {apiKeys.map((k) => (
                  <div
                    key={k.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs"
                  >
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-[var(--fc-text)]">{k.name}</span>
                        <span className="font-mono text-[var(--fc-muted)]">{k.keyPrefix}…</span>
                        <StatusLabel
                          tone={k.revokedAt ? 'error' : 'success'}
                          label={k.revokedAt ? 'Revoked' : 'Active'}
                        />
                      </div>
                      <div className="font-mono text-[11px] text-[var(--fc-muted)]">
                        {k.permissions.join(' · ')}
                      </div>
                    </div>
                    {!k.revokedAt && (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Revoke ${k.name}`}
                        onClick={() => onRevokeApiKey(k.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-[var(--fc-error)]" />
                        Revoke
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </Surface>

      <Surface className="overflow-hidden p-0">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--fc-border)] px-5 py-3.5">
          <h2 className="font-display text-base font-semibold text-[var(--fc-text)]">
            Audit History ({filteredLogs.length})
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <Select
              aria-label="Filter by action"
              value={actionFilter}
              onChange={(e) => {
                setActionFilter(e.target.value);
                setPage(1);
              }}
              className="text-xs"
            >
              <option value="all">All actions</option>
              {distinctActions.map((act) => (
                <option key={act} value={act}>
                  {act}
                </option>
              ))}
            </Select>
            <div className="w-full sm:w-56">
              <Input
                type="search"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPage(1);
                }}
                placeholder="Filter actor, resource, or ref..."
                aria-label="Filter audit logs"
              />
            </div>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-[var(--fc-border)] bg-[var(--fc-surface-subtle)] text-xs font-medium text-[var(--fc-muted)]">
              <tr>
                <th className="px-5 py-2.5">Timestamp</th>
                <th className="px-5 py-2.5">Actor</th>
                <th className="px-5 py-2.5">Action</th>
                <th className="px-5 py-2.5">Resource</th>
                <th className="px-5 py-2.5">Correlation</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--fc-border)]">
              {pagedLogs.map((entry) => (
                <tr key={entry.id} className="hover:bg-[var(--fc-surface-subtle)]/40">
                  <td className="px-5 py-3 font-mono text-xs text-[var(--fc-muted)]">
                    {new Date(entry.createdAt).toLocaleString()}
                  </td>
                  <td className="px-5 py-3 text-xs text-[var(--fc-text)]">{entry.actorEmail}</td>
                  <td className="px-5 py-3 font-mono text-xs font-medium text-[var(--fc-text)]">
                    {entry.action}
                  </td>
                  <td className="px-5 py-3 font-mono text-xs text-[var(--fc-muted)]">
                    {entry.resourceType} #{entry.resourceId}
                  </td>
                  <td className="px-5 py-3 font-mono text-xs text-[var(--fc-muted)]">
                    {entry.correlationId.slice(0, 12)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {totalPages > 1 && (
          <div className="flex items-center justify-between border-t border-[var(--fc-border)] px-5 py-3 text-xs text-[var(--fc-muted)]">
            <span>
              Showing {(safePage - 1) * AUDIT_PAGE_SIZE + 1}–
              {Math.min(safePage * AUDIT_PAGE_SIZE, filteredLogs.length)} of {filteredLogs.length}
            </span>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={safePage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                Previous
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={safePage >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                Next
              </Button>
            </div>
          </div>
        )}
      </Surface>
    </div>
  );
};
