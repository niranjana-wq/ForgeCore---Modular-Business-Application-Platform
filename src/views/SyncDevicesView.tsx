import React, { useState } from 'react';
import {
  CheckCircle2,
  GitMerge,
  Laptop,
  RefreshCw,
  Smartphone,
  Trash2,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type {
  PairedDevice,
  SyncConflict,
} from '../packages/forgecore-api-client/index.ts';
import type { QueuedOfflineMutation } from '../lib/offline-store.ts';
import {
  Button,
  EmptyState,
  Input,
  MetricStrip,
  SectionHeader,
  Select,
  StatusLabel,
  Surface,
} from '../packages/forgecore-ui/index.tsx';

interface SyncDevicesViewProps {
  isOffline: boolean;
  localDeviceId: string;
  lastSyncedAt: string | null;
  queuedMutations: QueuedOfflineMutation[];
  conflicts: SyncConflict[];
  devices: PairedDevice[];
  migrationRequired?: boolean;
  onSyncNow: () => Promise<void>;
  onDiscardQueuedMutation: (clientMutationId: string) => Promise<void>;
  onResolveConflict: (
    conflictId: number,
    payload: { resolution: 'local' | 'server' | 'merge'; mergedTitle?: string },
  ) => Promise<void>;
  onCreatePairCode: (payload: {
    platform: 'web' | 'mobile' | 'desktop';
    deviceName: string;
  }) => Promise<{ pairingCode: string; expiresAt: string } | null>;
  onClaimPairCode: (payload: {
    pairingCode: string;
    deviceId: string;
    platform: 'web' | 'mobile' | 'desktop';
    deviceName: string;
  }) => Promise<boolean>;
  onHeartbeatDevice: (deviceId: string) => Promise<void>;
  onRevokeDevice: (deviceId: string) => Promise<void>;
}

export const SyncDevicesView: React.FC<SyncDevicesViewProps> = ({
  isOffline,
  localDeviceId,
  lastSyncedAt,
  queuedMutations,
  conflicts,
  devices,
  migrationRequired = false,
  onSyncNow,
  onDiscardQueuedMutation,
  onResolveConflict,
  onCreatePairCode,
  onClaimPairCode,
  onHeartbeatDevice,
  onRevokeDevice,
}) => {
  const [syncing, setSyncing] = useState(false);
  const [resolvingId, setResolvingId] = useState<number | null>(null);
  const [mergedTitles, setMergedTitles] = useState<Record<number, string>>({});

  // Device pairing forms
  const [newPlatform, setNewPlatform] = useState<'web' | 'mobile' | 'desktop'>('mobile');
  const [newDeviceName, setNewDeviceName] = useState('Field Tablet');
  const [issuedCode, setIssuedCode] = useState<{ pairingCode: string; expiresAt: string } | null>(null);

  const [claimCode, setClaimCode] = useState('');
  const [claimName, setClaimName] = useState('This Browser Workspace');
  const [claimPlatform, setClaimPlatform] = useState<'web' | 'mobile' | 'desktop'>('web');
  const [busyPairing, setBusyPairing] = useState(false);

  const pairedCount = devices.filter((d) => d.status === 'paired').length;
  const openConflicts = conflicts.filter((c) => c.status === 'open');

  const handleSync = async () => {
    setSyncing(true);
    try {
      await onSyncNow();
    } finally {
      setSyncing(false);
    }
  };

  const handleCreateCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyPairing(true);
    try {
      const res = await onCreatePairCode({
        platform: newPlatform,
        deviceName: newDeviceName.trim() || `${newPlatform} companion`,
      });
      if (res) setIssuedCode(res);
    } finally {
      setBusyPairing(false);
    }
  };

  const handleClaim = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!claimCode.trim()) return;
    setBusyPairing(true);
    try {
      const ok = await onClaimPairCode({
        pairingCode: claimCode.trim(),
        deviceId: localDeviceId,
        platform: claimPlatform,
        deviceName: claimName.trim() || 'Companion Device',
      });
      if (ok) setClaimCode('');
    } finally {
      setBusyPairing(false);
    }
  };

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Sync &amp; Multi-Device Pairing"
        description="Manage IndexedDB offline mutation queues, optimistic concurrency conflict resolution, and paired mobile or desktop companions."
        action={
          <Button
            size="sm"
            variant="primary"
            disabled={isOffline || syncing}
            onClick={handleSync}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
            <span>{syncing ? 'Synchronizing…' : 'Sync Now'}</span>
          </Button>
        }
      />

      {migrationRequired && (
        <div className="rounded-lg border border-dashed border-[var(--fc-border)] px-4 py-3 text-xs text-[var(--fc-muted)]">
          Run{' '}
          <span className="font-mono text-[var(--fc-text)]">
            supabase/migrations/013_m2_devices_sync_and_conflicts.sql
          </span>{' '}
          in your Supabase SQL Editor to enable multi-device pairing and conflict resolution history.
        </div>
      )}

      <MetricStrip
        items={[
          {
            label: 'Connectivity',
            value: isOffline ? 'Offline' : 'Online',
            hint: lastSyncedAt
              ? `Synced ${new Date(lastSyncedAt).toLocaleTimeString()}`
              : 'Local cache ready',
          },
          {
            label: 'Queued Offline Edits',
            value: queuedMutations.length,
            hint: queuedMutations.length > 0 ? 'Pending delta sync push' : 'All changes flushed',
          },
          {
            label: 'Open Conflicts',
            value: openConflicts.length,
            hint: openConflicts.length > 0 ? 'Requires merge decision' : 'No version collisions',
          },
          {
            label: 'Paired Devices',
            value: pairedCount,
            hint: `Local ID ${localDeviceId.slice(0, 14)}…`,
          },
        ]}
      />

      {/* Delta Sync Queue */}
      <Surface className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-[var(--fc-text)]">
              Offline Cache &amp; Delta Synchronization
            </h2>
            <p className="text-xs text-[var(--fc-muted)]">
              Mutations created while offline are queued in IndexedDB and replayed idempotently upon reconnection.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface-subtle)] px-3 py-2 text-xs text-[var(--fc-muted)]">
          <div className="flex items-center gap-2">
            {isOffline ? (
              <WifiOff className="h-4 w-4 text-[var(--fc-warning)]" />
            ) : (
              <Wifi className="h-4 w-4 text-[var(--fc-success)]" />
            )}
            <span>
              {isOffline
                ? 'Browser is currently offline. Record creates, edits, and deletes are saved locally.'
                : 'Connected to ForgeCore sync API. Idempotency protection prevents duplicate replays.'}
            </span>
          </div>
          <span className="font-mono text-[11px] tabular-nums">Device: {localDeviceId}</span>
        </div>

        {queuedMutations.length === 0 ? (
          <EmptyState
            title="Offline queue is empty"
            description="All offline edits have synchronized cleanly with the organization database."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-[var(--fc-border)] text-xs font-medium text-[var(--fc-muted)]">
                  <th className="py-2 pr-4">Operation</th>
                  <th className="py-2 pr-4">Module / Target</th>
                  <th className="py-2 pr-4">Title / Stage</th>
                  <th className="py-2 pr-4">Queued At</th>
                  <th className="py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--fc-border)]">
                {queuedMutations.map((m) => (
                  <tr key={m.clientMutationId}>
                    <td className="py-2.5 pr-4">
                      <StatusLabel label={m.operation} tone="warning" />
                    </td>
                    <td className="py-2.5 pr-4 font-mono text-xs text-[var(--fc-text)]">
                      {m.moduleKey ?? `Record #${m.recordId}`}
                    </td>
                    <td className="py-2.5 pr-4 text-xs text-[var(--fc-text)]">
                      {m.title ?? '—'} {m.status ? `(${m.status})` : ''}
                    </td>
                    <td className="py-2.5 pr-4 text-xs text-[var(--fc-muted)] tabular-nums">
                      {new Date(m.createdAt).toLocaleString()}
                    </td>
                    <td className="py-2.5 text-right">
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => onDiscardQueuedMutation(m.clientMutationId)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        <span>Discard</span>
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Surface>

      {/* Conflict Resolution */}
      <Surface className="space-y-4">
        <div>
          <h2 className="text-base font-semibold text-[var(--fc-text)]">Sync Conflict Resolution</h2>
          <p className="text-xs text-[var(--fc-muted)]">
            When two devices modify the same record version, inspect client vs server values and choose how to resolve.
          </p>
        </div>

        {openConflicts.length === 0 ? (
          <EmptyState
            title="No unresolved sync conflicts"
            description="Optimistic concurrency versions match cleanly across all synced devices."
          />
        ) : (
          <div className="space-y-4">
            {openConflicts.map((conflict) => {
              const clientTitle = String(conflict.clientPayloadJson.title ?? '');
              const clientStatus = String(conflict.clientPayloadJson.status ?? '');
              const serverTitle = String(conflict.serverPayloadJson.title ?? '');
              const serverStatus = String(conflict.serverPayloadJson.status ?? '');
              const defaultMergeTitle =
                mergedTitles[conflict.id] ?? `${clientTitle || serverTitle}`;

              return (
                <div
                  key={conflict.id}
                  className="rounded-xl border border-[var(--fc-border)] bg-[var(--fc-surface-subtle)] p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-sm font-semibold text-[var(--fc-text)]">
                      <GitMerge className="h-4 w-4 text-[var(--fc-primary)]" />
                      <span>
                        Record #{conflict.recordId} (Base v{conflict.baseVersion} vs Server v
                        {conflict.serverVersion})
                      </span>
                    </div>
                    <span className="font-mono text-xs text-[var(--fc-muted)]">
                      Device: {conflict.deviceId}
                    </span>
                  </div>

                  <div className="mt-3 grid gap-3 md:grid-cols-2">
                    <div className="rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] p-3 text-xs">
                      <div className="font-semibold text-[var(--fc-text)]">Local Device Change</div>
                      <div className="mt-1 text-[var(--fc-muted)]">
                        Operation:{' '}
                        <span className="font-mono">
                          {String(conflict.clientPayloadJson.operation ?? 'update')}
                        </span>
                      </div>
                      <div className="mt-1">Title: {clientTitle || '—'}</div>
                      <div>Status: {clientStatus || '—'}</div>
                    </div>
                    <div className="rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] p-3 text-xs">
                      <div className="font-semibold text-[var(--fc-text)]">Current Server State</div>
                      <div className="mt-1 text-[var(--fc-muted)]">
                        Version: <span className="font-mono">v{conflict.serverVersion}</span>
                      </div>
                      <div className="mt-1">Title: {serverTitle || '—'}</div>
                      <div>Status: {serverStatus || '—'}</div>
                    </div>
                  </div>

                  <div className="mt-3 flex flex-wrap items-end gap-2">
                    <div className="min-w-[220px] flex-1">
                      <label className="block space-y-1">
                        <span className="text-xs font-medium text-[var(--fc-muted)]">
                          Merged Title (for Merge &amp; Save)
                        </span>
                        <Input
                          value={defaultMergeTitle}
                          onChange={(e) =>
                            setMergedTitles((prev) => ({
                              ...prev,
                              [conflict.id]: e.target.value,
                            }))
                          }
                        />
                      </label>
                    </div>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={resolvingId === conflict.id}
                      onClick={async () => {
                        setResolvingId(conflict.id);
                        try {
                          await onResolveConflict(conflict.id, { resolution: 'server' });
                        } finally {
                          setResolvingId(null);
                        }
                      }}
                    >
                      Use Server
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={resolvingId === conflict.id}
                      onClick={async () => {
                        setResolvingId(conflict.id);
                        try {
                          await onResolveConflict(conflict.id, { resolution: 'local' });
                        } finally {
                          setResolvingId(null);
                        }
                      }}
                    >
                      Keep Local
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={resolvingId === conflict.id}
                      onClick={async () => {
                        setResolvingId(conflict.id);
                        try {
                          await onResolveConflict(conflict.id, {
                            resolution: 'merge',
                            mergedTitle: defaultMergeTitle,
                          });
                        } finally {
                          setResolvingId(null);
                        }
                      }}
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      <span>Merge &amp; Save</span>
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Surface>

      {/* Multi-Device Pairing */}
      <Surface className="space-y-4">
        <div>
          <h2 className="text-base font-semibold text-[var(--fc-text)]">
            Multi-Device Pairing Registry
          </h2>
          <p className="text-xs text-[var(--fc-muted)]">
            Pair mobile PWAs, desktop shells, and field tablets to this organization with revocable device access.
          </p>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <form
            onSubmit={handleCreateCode}
            className="space-y-3 rounded-xl border border-[var(--fc-border)] bg-[var(--fc-surface-subtle)] p-4"
          >
            <div className="text-xs font-semibold uppercase tracking-wide text-[var(--fc-muted)]">
              1. Issue Pairing Code
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="text-xs font-medium text-[var(--fc-muted)]">Platform</span>
                <Select
                  className="w-full"
                  value={newPlatform}
                  onChange={(e) => setNewPlatform(e.target.value as 'web' | 'mobile' | 'desktop')}
                >
                  <option value="mobile">Mobile PWA</option>
                  <option value="desktop">Desktop App</option>
                  <option value="web">Web Browser</option>
                </Select>
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium text-[var(--fc-muted)]">Companion Name</span>
                <Input
                  value={newDeviceName}
                  onChange={(e) => setNewDeviceName(e.target.value)}
                  placeholder="e.g. Ops iPhone 16"
                />
              </label>
            </div>
            <div className="flex items-center justify-between gap-3">
              <Button size="sm" variant="primary" type="submit" disabled={busyPairing || isOffline}>
                <Smartphone className="h-3.5 w-3.5" />
                <span>Generate Pairing Code</span>
              </Button>
              {issuedCode && (
                <div className="font-mono text-sm font-bold tracking-wider text-[var(--fc-text)]">
                  {issuedCode.pairingCode}
                </div>
              )}
            </div>
          </form>

          <form
            onSubmit={handleClaim}
            className="space-y-3 rounded-xl border border-[var(--fc-border)] bg-[var(--fc-surface-subtle)] p-4"
          >
            <div className="text-xs font-semibold uppercase tracking-wide text-[var(--fc-muted)]">
              2. Pair Current Device
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block space-y-1">
                <span className="text-xs font-medium text-[var(--fc-muted)]">Pairing Code</span>
                <Input
                  value={claimCode}
                  onChange={(e) => setClaimCode(e.target.value)}
                  placeholder="ABCD-2345"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium text-[var(--fc-muted)]">Device Label</span>
                <Input value={claimName} onChange={(e) => setClaimName(e.target.value)} />
              </label>
              <label className="block space-y-1">
                <span className="text-xs font-medium text-[var(--fc-muted)]">Platform</span>
                <Select
                  className="w-full"
                  value={claimPlatform}
                  onChange={(e) => setClaimPlatform(e.target.value as 'web' | 'mobile' | 'desktop')}
                >
                  <option value="web">Web Browser</option>
                  <option value="mobile">Mobile PWA</option>
                  <option value="desktop">Desktop App</option>
                </Select>
              </label>
            </div>
            <Button
              size="sm"
              variant="secondary"
              type="submit"
              disabled={busyPairing || isOffline || !claimCode.trim()}
            >
              <Laptop className="h-3.5 w-3.5" />
              <span>Pair This Browser</span>
            </Button>
          </form>
        </div>

        {devices.length === 0 ? (
          <EmptyState
            title="No paired devices yet"
            description="Generate a pairing code above and claim it on your mobile or desktop ForgeCore client."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-[var(--fc-border)] text-xs font-medium text-[var(--fc-muted)]">
                  <th className="py-2 pr-4">Device</th>
                  <th className="py-2 pr-4">Platform</th>
                  <th className="py-2 pr-4">Status</th>
                  <th className="py-2 pr-4">Last Seen</th>
                  <th className="py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--fc-border)]">
                {devices.map((dev) => (
                  <tr key={dev.id}>
                    <td className="py-2.5 pr-4">
                      <div className="text-xs font-semibold text-[var(--fc-text)]">
                        {dev.deviceName}{' '}
                        {dev.deviceId === localDeviceId && (
                          <span className="font-normal text-[var(--fc-muted)]">(This device)</span>
                        )}
                      </div>
                      <div className="font-mono text-[11px] text-[var(--fc-muted)]">
                        {dev.deviceId}
                      </div>
                    </td>
                    <td className="py-2.5 pr-4 text-xs capitalize text-[var(--fc-text)]">
                      {dev.platform}
                    </td>
                    <td className="py-2.5 pr-4">
                      <StatusLabel
                        label={dev.status}
                        tone={
                          dev.status === 'paired'
                            ? 'success'
                            : dev.status === 'revoked'
                              ? 'error'
                              : 'warning'
                        }
                      />
                    </td>
                    <td className="py-2.5 pr-4 text-xs text-[var(--fc-muted)] tabular-nums">
                      {dev.lastSeenAt ? new Date(dev.lastSeenAt).toLocaleString() : 'Never'}
                    </td>
                    <td className="py-2.5 text-right">
                      {dev.status === 'paired' && (
                        <div className="inline-flex items-center gap-1.5">
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={isOffline}
                            onClick={() => onHeartbeatDevice(dev.deviceId)}
                          >
                            Ping
                          </Button>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={isOffline}
                            onClick={() => onRevokeDevice(dev.deviceId)}
                          >
                            Revoke
                          </Button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Surface>
    </div>
  );
};
