import React, { useState } from 'react';
import { Bell, Play, RefreshCw, Webhook } from 'lucide-react';
import {
  Button,
  Input,
  SectionHeader,
  Select,
  StatusLabel,
  Surface,
} from '../packages/forgecore-ui/index.tsx';
import type {
  IntegrationEntry,
  NotificationEntry,
  OutboxEventEntry,
} from '../packages/forgecore-api-client/index.ts';

interface OutboxIntegrationsViewProps {
  events: OutboxEventEntry[];
  notifications: NotificationEntry[];
  integrations: IntegrationEntry[];
  onDispatchOutbox: (simulateFailure: boolean) => Promise<void>;
  onRetryEvent: (id: number) => Promise<void>;
  onSendNotification: (payload: {
    channel: 'in-app' | 'email';
    recipient: string;
    subject: string;
    body: string;
  }) => Promise<void>;
  onRegisterIntegration: (adapterKey: string, endpoint: string) => Promise<void>;
  onTestIntegration: (integrationId: number) => Promise<void>;
}

export const OutboxIntegrationsView: React.FC<OutboxIntegrationsViewProps> = ({
  events,
  notifications,
  integrations,
  onDispatchOutbox,
  onRetryEvent,
  onSendNotification,
  onRegisterIntegration,
  onTestIntegration,
}) => {
  const [testingId, setTestingId] = useState<number | null>(null);
  const [channel, setChannel] = useState<'in-app' | 'email'>('in-app');
  const [recipient, setRecipient] = useState('');
  const [subject, setSubject] = useState('');
  const [adapterKey, setAdapterKey] = useState('crm.sync');
  const [endpoint, setEndpoint] = useState('');
  const [dispatching, setDispatching] = useState(false);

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
      body: subject.trim(),
    });
    setRecipient('');
    setSubject('');
  };

  const handleIntegrationSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adapterKey.trim() || !endpoint.trim()) return;
    await onRegisterIntegration(adapterKey.trim(), endpoint.trim());
    setEndpoint('');
  };

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Outbox, Notifications & Adapters"
        description="At-least-once transactional outbox dispatch with idempotency, retry visibility, notification delivery logs, and external integration adapters."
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
                          : evt.status === 'failed'
                            ? 'error'
                            : 'warning'
                      }
                      label={evt.status}
                    />
                  </td>
                  <td className="px-5 py-3 text-right">
                    {evt.status === 'failed' ? (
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

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Surface className="space-y-4">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-[var(--fc-primary)]" />
            <h2 className="font-display text-base font-semibold text-[var(--fc-text)]">
              Notifications ({notifications.length})
            </h2>
          </div>

          <form onSubmit={handleNotifySubmit} className="grid grid-cols-1 gap-2 sm:grid-cols-12">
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
                placeholder="Recipient"
                required
              />
            </div>
            <div className="sm:col-span-3">
              <Input
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                placeholder="Subject"
                required
              />
            </div>
            <div className="sm:col-span-2">
              <Button type="submit" variant="primary" className="w-full">
                Send
              </Button>
            </div>
          </form>

          <div className="divide-y divide-[var(--fc-border)]">
            {notifications.slice(0, 5).map((n) => (
              <div key={n.id} className="flex items-center justify-between gap-2 py-2.5 text-xs">
                <div>
                  <div className="font-medium text-[var(--fc-text)]">{n.subject}</div>
                  <div className="text-[var(--fc-muted)]">
                    {n.channel} · {n.recipient}
                  </div>
                </div>
                <StatusLabel tone="success" label={n.status} />
              </div>
            ))}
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

          <div className="divide-y divide-[var(--fc-border)]">
            {integrations.slice(0, 6).map((intg) => (
              <div key={intg.id} className="flex items-center justify-between gap-3 py-2.5 text-xs">
                <div className="min-w-0 flex-1">
                  <div className="font-mono font-medium text-[var(--fc-text)]">
                    {intg.adapterKey}
                  </div>
                  <div className="truncate text-[var(--fc-muted)]">{intg.lastOutcome}</div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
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
                </div>
              </div>
            ))}
          </div>
        </Surface>
      </div>
    </div>
  );
};
