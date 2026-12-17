import React, { useState } from 'react';
import {
  Bell,
  Check,
  Copy,
  Cpu,
  KeyRound,
  Play,
  RefreshCw,
  Trash2,
  Webhook,
} from 'lucide-react';
import {
  Button,
  Input,
  SectionHeader,
  Select,
  StatusLabel,
  Surface,
} from '../packages/forgecore-ui/index.tsx';
import type {
  BackgroundJobEntry,
  EmailProviderInfo,
  IntegrationEntry,
  NotificationEntry,
  NotificationPreferenceEntry,
  OutboxEventEntry,
  PairedDevice,
  WorkerNodeEntry,
} from '../packages/forgecore-api-client/index.ts';

interface OutboxIntegrationsViewProps {
  events: OutboxEventEntry[];
  jobs: BackgroundJobEntry[];
  jobsMigrationRequired: boolean;
  workers?: WorkerNodeEntry[];
  pairedDevices?: PairedDevice[];
  notifications: NotificationEntry[];
  emailProvider?: EmailProviderInfo | null;
  notificationPreferences: NotificationPreferenceEntry[];
  prefsMigrationRequired: boolean;
  integrations: IntegrationEntry[];
  onDispatchOutbox: (simulateFailure: boolean) => Promise<void>;
  onRetryEvent: (id: number) => Promise<void>;
  onEnqueueJob: (payload: {
    jobType: string;
    executionTarget?: 'any' | 'cloud' | 'local';
    targetDeviceId?: string;
    requiredCapabilities?: string[];
    runImmediately?: boolean;
  }) => Promise<void>;
  onCancelJob: (jobId: string) => Promise<void>;
  onRetryJob: (jobId: string) => Promise<void>;
  onSendNotification: (payload: {
    channel: 'in-app' | 'email';
    recipient: string;
    subject: string;
    body: string;
  }) => Promise<void>;
  onRetryNotification: (notificationId: number) => Promise<void>;
  onSetNotificationPreference: (payload: {
    recipient: string;
    channel: 'in-app' | 'email';
    unsubscribed: boolean;
  }) => Promise<void>;
  onRegisterIntegration: (
    adapterKey: string,
    endpoint: string,
  ) => Promise<{ webhookSecret?: string } | null>;
  onRotateIntegrationSecret: (
    integrationId: number,
  ) => Promise<{ webhookSecret: string } | null>;
  onDeleteIntegration: (integrationId: number) => Promise<void>;
  onTestIntegration: (integrationId: number) => Promise<void>;
}

export const OutboxIntegrationsView: React.FC<OutboxIntegrationsViewProps> = ({
  events,
  jobs,
  jobsMigrationRequired,
  workers = [],
  pairedDevices = [],
  notifications,
  emailProvider,
  notificationPreferences,
  prefsMigrationRequired,
  integrations,
  onDispatchOutbox,
  onRetryEvent,
  onEnqueueJob,
  onCancelJob,
  onRetryJob,
  onSendNotification,
  onRetryNotification,
  onSetNotificationPreference,
  onRegisterIntegration,
  onRotateIntegrationSecret,
  onDeleteIntegration,
  onTestIntegration,
}) => {
  const [testingId, setTestingId] = useState<number | null>(null);
  const [rotatingId, setRotatingId] = useState<number | null>(null);
  const [retryingNotifId, setRetryingNotifId] = useState<number | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [revealedSecret, setRevealedSecret] = useState<string | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);

  const [channel, setChannel] = useState<'in-app' | 'email'>('in-app');
  const [recipient, setRecipient] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [notifFilter, setNotifFilter] = useState<'all' | 'in-app' | 'email' | 'failed'>('all');
  const [prefRecipient, setPrefRecipient] = useState('');
  const [prefChannel, setPrefChannel] = useState<'in-app' | 'email'>('email');
  const [prefUnsubscribed, setPrefUnsubscribed] = useState(true);

  const [jobType, setJobType] = useState('outbox.dispatch');
  const [executionTarget, setExecutionTarget] = useState<'any' | 'cloud' | 'local'>('any');
  const [targetDeviceId, setTargetDeviceId] = useState('');
  const [queueingJob, setQueueingJob] = useState(false);

  const [adapterKey, setAdapterKey] = useState('crm.sync');
  const [endpoint, setEndpoint] = useState('');
  const [dispatching, setDispatching] = useState(false);

  const filteredNotifications = notifications.filter((n) => {
    if (notifFilter === 'in-app') return n.channel === 'in-app';
    if (notifFilter === 'email') return n.channel === 'email';
    if (notifFilter === 'failed') return n.status === 'failed' || n.status === 'queued';
    return true;
  });

  const handleDispatch = async (simulateFailure: boolean) => {
    setDispatching(true);
    try {
      await onDispatchOutbox(simulateFailure);
    } finally {
      setDispatching(false);
    }
  };

  const handleNotifySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!recipient.trim() || !subject.trim()) return;
    await onSendNotification({
      channel,
      recipient: recipient.trim(),
      subject: subject.trim(),
      body: body.trim() || subject.trim(),
    });
    setRecipient('');
    setSubject('');
    setBody('');
  };

  const handlePrefSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prefRecipient.trim()) return;
    await onSetNotificationPreference({
      recipient: prefRecipient.trim(),
      channel: prefChannel,
      unsubscribed: prefUnsubscribed,
    });
    setPrefRecipient('');
  };

  const handleIntegrationSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adapterKey.trim() || !endpoint.trim()) return;
    setRevealedSecret(null);
    setCopiedSecret(false);
    const res = await onRegisterIntegration(adapterKey.trim(), endpoint.trim());
    if (res?.webhookSecret) {
      setRevealedSecret(res.webhookSecret);
    }
    setEndpoint('');
  };

  const handleCopySecret = async () => {
    if (!revealedSecret) return;
    await navigator.clipboard.writeText(revealedSecret);
    setCopiedSecret(true);
  };

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Outbox, Jobs, Notifications & Adapters"
        description="At-least-once transactional outbox dispatch, durable background job leases, notification opt-out preferences, and encrypted webhook adapters."
        action={
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={dispatching}
              onClick={() => handleDispatch(true)}
            >
              Simulate Failure
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={dispatching}
              onClick={() => handleDispatch(false)}
            >
              <Play className="h-3.5 w-3.5" />
              Dispatch Pending
            </Button>
          </div>
        }
      />

      <Surface className="overflow-hidden p-0">
        <div className="border-b border-[var(--fc-border)] px-5 py-3.5">
          <h2 className="font-display text-base font-semibold text-[var(--fc-text)]">
            Transactional Outbox ({events.length})
          </h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-[var(--fc-border)] bg-[var(--fc-surface-subtle)] text-xs font-medium text-[var(--fc-muted)]">
              <tr>
                <th className="px-5 py-2.5">Event</th>
                <th className="px-5 py-2.5">Event / Correlation ID</th>
                <th className="px-5 py-2.5">Attempts</th>
                <th className="px-5 py-2.5">Status</th>
                <th className="px-5 py-2.5 text-right">Recovery</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--fc-border)]">
              {events.map((evt) => (
                <tr key={evt.id} className="hover:bg-[var(--fc-surface-subtle)]/40">
                  <td className="px-5 py-3">
                    <div className="font-medium text-[var(--fc-text)]">{evt.eventType}</div>
                    {evt.lastError && (
                      <div className="text-xs text-[var(--fc-error)]">{evt.lastError}</div>
                    )}
                  </td>
                  <td className="px-5 py-3 font-mono text-xs text-[var(--fc-muted)]">
                    <div>{evt.eventId.slice(0, 14)}</div>
                    <div>corr: {evt.correlationId.slice(0, 12)}</div>
                  </td>
                  <td className="px-5 py-3 font-mono text-xs">{evt.attempts}</td>
                  <td className="px-5 py-3">
                    <StatusLabel
                      tone={
                        evt.status === 'completed'
                          ? 'success'
                          : evt.status === 'failed' || evt.status === 'dead_letter'
                            ? 'error'
                            : 'warning'
                      }
                      label={evt.status}
                    />
                  </td>
                  <td className="px-5 py-3 text-right">
                    {evt.status === 'failed' || evt.status === 'dead_letter' ? (
                      <Button size="sm" variant="secondary" onClick={() => onRetryEvent(evt.id)}>
                        <RefreshCw className="h-3.5 w-3.5" />
                        Retry
                      </Button>
                    ) : (
                      <span className="text-xs text-[var(--fc-muted)]">
                        {evt.status === 'completed' ? 'Dispatched' : 'Queued'}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Surface>

      {/* Durable Background Jobs Queue */}
      <Surface className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Cpu className="h-4 w-4 text-[var(--fc-primary)]" />
            <div>
              <h2 className="font-display text-base font-semibold text-[var(--fc-text)]">
                Background Job Queue ({jobs.length})
              </h2>
              <p className="text-xs text-[var(--fc-muted)]">
                Idempotent tenant background tasks with lease tracking, backoff retries, and dead-letter recovery.
              </p>
            </div>
          </div>

          {!jobsMigrationRequired && (
            <div className="flex flex-wrap items-center gap-2">
              <Select
                aria-label="Job type"
                value={jobType}
                onChange={(e) => setJobType(e.target.value)}
              >
                <option value="outbox.dispatch">outbox.dispatch</option>
                <option value="audit.digest">audit.digest</option>
                <option value="quota.reconcile">quota.reconcile</option>
              </Select>
              <Select
                aria-label="Execution target"
                value={executionTarget}
                onChange={(e) =>
                  setExecutionTarget(e.target.value as 'any' | 'cloud' | 'local')
                }
              >
                <option value="any">Any Worker</option>
                <option value="cloud">Cloud Worker</option>
                <option value="local">Local Device Worker</option>
              </Select>
              {executionTarget === 'local' && (
                <Select
                  aria-label="Target device"
                  value={targetDeviceId}
                  onChange={(e) => setTargetDeviceId(e.target.value)}
                >
                  <option value="">Any local worker</option>
                  {pairedDevices
                    .filter((d) => d.status === 'paired')
                    .map((d) => (
                      <option key={d.id} value={d.deviceId}>
                        {d.deviceName} ({d.deviceId.slice(0, 10)})
                      </option>
                    ))}
                </Select>
              )}
              <Button
                size="sm"
                variant="secondary"
                disabled={queueingJob}
                onClick={async () => {
                  setQueueingJob(true);
                  try {
                    await onEnqueueJob({
                      jobType,
                      executionTarget,
                      ...(executionTarget === 'local' && targetDeviceId
                        ? { targetDeviceId }
                        : {}),
                      runImmediately: executionTarget !== 'local',
                    });
                  } finally {
                    setQueueingJob(false);
                  }
                }}
              >
                <Play className="h-3.5 w-3.5" />
                {queueingJob
                  ? 'Queueing...'
                  : executionTarget === 'local'
                    ? 'Queue Local Job'
                    : 'Run Job'}
              </Button>
            </div>
          )}
        </div>

        {workers.length > 0 && (
          <div className="flex flex-wrap gap-2 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface-subtle)] p-2.5 text-xs">
            <span className="font-medium text-[var(--fc-text)]">Connected Workers:</span>
            {workers.slice(0, 6).map((w) => (
              <span
                key={w.workerId}
                className="inline-flex items-center gap-1.5 rounded border border-[var(--fc-border)] bg-[var(--fc-surface)] px-2 py-0.5 font-mono text-[11px]"
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    w.status === 'online' && !w.stale
                      ? 'bg-[var(--fc-success)]'
                      : 'bg-[var(--fc-warning)]'
                  }`}
                />
                <span>{w.workerId}</span>
                <span className="text-[var(--fc-muted)]">
                  [{w.workerMode}
                  {w.deviceId ? `:${w.deviceId.slice(0, 8)}` : ''}]
                </span>
              </span>
            ))}
          </div>
        )}

        {jobsMigrationRequired ? (
          <div className="rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface-subtle)] p-3 text-xs text-[var(--fc-muted)]">
            Run <span className="font-mono font-medium text-[var(--fc-text)]">supabase/migrations/003_lifecycle_jobs_and_dlq.sql</span> in Supabase SQL Editor to activate durable background jobs, notification opt-outs, and encrypted adapter secrets.
          </div>
        ) : jobs.length === 0 ? (
          <p className="text-xs text-[var(--fc-muted)]">No background jobs queued yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[var(--fc-border)] bg-[var(--fc-surface-subtle)] font-medium text-[var(--fc-muted)]">
                <tr>
                  <th className="px-4 py-2">Job Type</th>
                  <th className="px-4 py-2">Target Routing</th>
                  <th className="px-4 py-2">Lease / Attempts</th>
                  <th className="px-4 py-2">Status</th>
                  <th className="px-4 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--fc-border)]">
                {jobs.slice(0, 10).map((job) => (
                  <tr key={job.id}>
                    <td className="px-4 py-2.5">
                      <div className="font-mono font-medium text-[var(--fc-text)]">
                        {job.jobType}
                      </div>
                      {job.lastError && (
                        <div className="text-[var(--fc-error)]">{job.lastError}</div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[var(--fc-muted)]">
                      <div>{job.executionTarget ?? 'any'}</div>
                      {job.targetDeviceId && (
                        <div className="text-[11px]">{job.targetDeviceId.slice(0, 14)}</div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[var(--fc-muted)]">
                      {job.leaseOwner ?? 'unclaimed'} · {job.attempts}/{job.maxAttempts}
                    </td>
                    <td className="px-4 py-2.5">
                      <StatusLabel
                        tone={
                          job.status === 'completed'
                            ? 'success'
                            : job.status === 'failed' || job.status === 'dead_letter'
                              ? 'error'
                              : 'warning'
                        }
                        label={job.status}
                      />
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {job.status === 'queued' ? (
                        <Button size="sm" variant="ghost" onClick={() => onCancelJob(job.id)}>
                          Cancel
                        </Button>
                      ) : job.status === 'failed' ||
                        job.status === 'dead_letter' ||
                        job.status === 'cancelled' ? (
                        <Button size="sm" variant="secondary" onClick={() => onRetryJob(job.id)}>
                          Retry
                        </Button>
                      ) : (
                        <span className="text-[var(--fc-muted)]">Done</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Surface>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Surface className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Bell className="h-4 w-4 text-[var(--fc-primary)]" />
              <h2 className="font-display text-base font-semibold text-[var(--fc-text)]">
                Notifications ({notifications.length})
              </h2>
            </div>
            <div className="flex items-center gap-1 rounded-lg bg-[var(--fc-surface-subtle)] p-1">
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'in-app', label: 'In-App' },
                  { id: 'email', label: 'Email' },
                  { id: 'failed', label: 'Failed' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setNotifFilter(tab.id)}
                  className={`whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
                    notifFilter === tab.id
                      ? 'bg-[var(--fc-surface)] text-[var(--fc-text)] shadow-2xs'
                      : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {channel === 'email' && emailProvider && (!emailProvider.configured || emailProvider.usingSandboxSender) && (
            <div className="rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface-subtle)] px-3 py-2 text-xs text-[var(--fc-muted)]">
              {!emailProvider.configured
                ? 'Neither RESEND_API_KEY nor Gmail SMTP (GMAIL_USER + GMAIL_APP_PASSWORD) is configured — email notifications will be queued until configured.'
                : emailProvider.ignoredPublicFromDomain
                  ? `EMAIL_FROM uses unverified public domain (${emailProvider.ignoredPublicFromDomain}), so Resend automatically uses ${emailProvider.fromAddress} (sandbox mode). Verify a custom domain or configure Gmail SMTP (GMAIL_USER + GMAIL_APP_PASSWORD) to email external recipients.`
                  : `Sender ${emailProvider.fromAddress} is in Resend sandbox mode: Resend rejects external recipients (HTTP 403) until a custom domain is verified or Gmail SMTP (GMAIL_USER + GMAIL_APP_PASSWORD) is configured.`}
            </div>
          )}

          <form onSubmit={handleNotifySubmit} className="space-y-2">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
              <div className="sm:col-span-3">
                <Select
                  aria-label="Notification channel"
                  value={channel}
                  onChange={(e) => setChannel(e.target.value as 'in-app' | 'email')}
                  className="w-full"
                >
                  <option value="in-app">In-App</option>
                  <option value="email">Email</option>
                </Select>
              </div>
              <div className="sm:col-span-4">
                <Input
                  value={recipient}
                  onChange={(e) => setRecipient(e.target.value)}
                  placeholder="Recipient email or team"
                  required
                />
              </div>
              <div className="sm:col-span-5">
                <Input
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  placeholder="Subject"
                  required
                />
              </div>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
              <div className="sm:col-span-10">
                <Input
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  placeholder="Message body (optional — defaults to subject)"
                />
              </div>
              <div className="sm:col-span-2">
                <Button type="submit" variant="primary" className="w-full">
                  Send
                </Button>
              </div>
            </div>
          </form>

          {!prefsMigrationRequired && (
            <form
              onSubmit={handlePrefSubmit}
              className="grid grid-cols-1 gap-2 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface-subtle)] p-2.5 sm:grid-cols-12"
            >
              <div className="sm:col-span-5">
                <Input
                  value={prefRecipient}
                  onChange={(e) => setPrefRecipient(e.target.value)}
                  placeholder="Recipient opt-out email"
                  required
                />
              </div>
              <div className="sm:col-span-3">
                <Select
                  aria-label="Preference channel"
                  value={prefChannel}
                  onChange={(e) =>
                    setPrefChannel(e.target.value as 'in-app' | 'email')
                  }
                  className="w-full"
                >
                  <option value="email">Email</option>
                  <option value="in-app">In-App</option>
                </Select>
              </div>
              <div className="sm:col-span-2">
                <Select
                  aria-label="Preference action"
                  value={prefUnsubscribed ? 'mute' : 'allow'}
                  onChange={(e) => setPrefUnsubscribed(e.target.value === 'mute')}
                  className="w-full"
                >
                  <option value="mute">Mute</option>
                  <option value="allow">Allow</option>
                </Select>
              </div>
              <div className="sm:col-span-2">
                <Button type="submit" size="sm" variant="secondary" className="h-full w-full">
                  Save
                </Button>
              </div>
            </form>
          )}

          {notificationPreferences.length > 0 && (
            <div className="flex flex-wrap gap-2 text-[11px] text-[var(--fc-muted)]">
              {notificationPreferences.slice(0, 6).map((p) => (
                <span
                  key={p.id}
                  className="rounded border border-[var(--fc-border)] px-2 py-0.5 font-mono"
                >
                  {p.recipient} ({p.channel}): {p.unsubscribed ? 'muted' : 'active'}
                </span>
              ))}
            </div>
          )}

          <div className="max-h-80 divide-y divide-[var(--fc-border)] overflow-y-auto">
            {filteredNotifications.length === 0 ? (
              <p className="py-4 text-xs text-[var(--fc-muted)]">
                No notifications match this filter.
              </p>
            ) : (
              filteredNotifications.slice(0, 20).map((n) => (
                <div key={n.id} className="space-y-1 py-2.5 text-xs">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-[var(--fc-text)]">{n.subject}</div>
                      <div className="text-[var(--fc-muted)] tabular-nums">
                        {n.channel} · {n.recipient}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <StatusLabel
                        tone={
                          n.status === 'failed'
                            ? 'error'
                            : n.status === 'queued'
                              ? 'warning'
                              : 'success'
                        }
                        label={n.status}
                      />
                      {(n.status === 'failed' || n.status === 'queued') && (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={retryingNotifId === n.id}
                          onClick={async () => {
                            setRetryingNotifId(n.id);
                            try {
                              await onRetryNotification(n.id);
                            } finally {
                              setRetryingNotifId(null);
                            }
                          }}
                        >
                          <RefreshCw
                            className={`h-3 w-3 ${retryingNotifId === n.id ? 'animate-spin' : ''}`}
                          />
                          {retryingNotifId === n.id ? 'Retrying...' : 'Retry'}
                        </Button>
                      )}
                    </div>
                  </div>
                  {n.body && (
                    <div
                      className={`break-words text-[11px] ${
                        n.status === 'failed' ? 'text-[var(--fc-error)]' : 'text-[var(--fc-muted)]'
                      }`}
                    >
                      {n.body}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </Surface>

        <Surface className="space-y-4">
          <div className="flex items-center gap-2">
            <Webhook className="h-4 w-4 text-[var(--fc-primary)]" />
            <h2 className="font-display text-base font-semibold text-[var(--fc-text)]">
              Integration Adapters ({integrations.length})
            </h2>
          </div>

          <form onSubmit={handleIntegrationSubmit} className="grid grid-cols-1 gap-2 sm:grid-cols-12">
            <div className="sm:col-span-4">
              <Input
                value={adapterKey}
                onChange={(e) => setAdapterKey(e.target.value)}
                placeholder="Adapter key"
                required
              />
            </div>
            <div className="sm:col-span-6">
              <Input
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder="https://api.partner.internal/hook"
                required
              />
            </div>
            <div className="sm:col-span-2">
              <Button type="submit" variant="secondary" className="w-full">
                Add
              </Button>
            </div>
          </form>

          {revealedSecret && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface-subtle)] p-2.5 text-xs">
              <div>
                <div className="font-medium text-[var(--fc-text)]">
                  Webhook Signing Secret (shown once):
                </div>
                <div className="font-mono text-[var(--fc-primary)]">{revealedSecret}</div>
              </div>
              <Button size="sm" variant="secondary" onClick={handleCopySecret}>
                {copiedSecret ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedSecret ? 'Copied' : 'Copy'}
              </Button>
            </div>
          )}

          <div className="divide-y divide-[var(--fc-border)]">
            {integrations.slice(0, 6).map((intg) => (
              <div key={intg.id} className="flex items-center justify-between gap-3 py-2.5 text-xs">
                <div className="min-w-0 flex-1">
                  <div className="font-mono font-medium text-[var(--fc-text)]">
                    {intg.adapterKey}
                    {intg.hasEncryptedSecret ? ' · encrypted' : ''}
                  </div>
                  <div className="truncate text-[var(--fc-muted)]">{intg.lastOutcome}</div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <StatusLabel
                    tone={intg.status === 'failed' ? 'error' : 'success'}
                    label={intg.status}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={testingId === intg.id}
                    onClick={async () => {
                      setTestingId(intg.id);
                      try {
                        await onTestIntegration(intg.id);
                      } finally {
                        setTestingId(null);
                      }
                    }}
                  >
                    {testingId === intg.id ? 'Testing...' : 'Test'}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    title="Rotate signing secret"
                    disabled={rotatingId === intg.id}
                    onClick={async () => {
                      setRotatingId(intg.id);
                      setRevealedSecret(null);
                      setCopiedSecret(false);
                      try {
                        const res = await onRotateIntegrationSecret(intg.id);
                        if (res?.webhookSecret) setRevealedSecret(res.webhookSecret);
                      } finally {
                        setRotatingId(null);
                      }
                    }}
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                  </Button>
                  {confirmDeleteId === intg.id ? (
                    <>
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={async () => {
                          await onDeleteIntegration(intg.id);
                          setConfirmDeleteId(null);
                        }}
                      >
                        Remove
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        Cancel
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      title="Delete integration"
                      onClick={() => setConfirmDeleteId(intg.id)}
                    >
                      <Trash2 className="h-3.5 w-3.5 text-[var(--fc-error)]" />
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </Surface>
      </div>
    </div>
  );
};
