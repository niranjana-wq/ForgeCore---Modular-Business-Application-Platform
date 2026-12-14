import React, { useMemo, useState } from 'react';
import { Bell, RefreshCw, X } from 'lucide-react';
import { Button, StatusLabel } from '../packages/forgecore-ui/index.tsx';
import type {
  EmailProviderInfo,
  NotificationEntry,
} from '../packages/forgecore-api-client/index.ts';

type NotificationFilter = 'all' | 'in-app' | 'email' | 'failed';

interface NotificationsInboxModalProps {
  open: boolean;
  notifications: NotificationEntry[];
  emailProvider?: EmailProviderInfo | null;
  canRetry: boolean;
  onClose: () => void;
  onRetryNotification: (notificationId: number) => Promise<void>;
  onOpenCompose: () => void;
}

export const NotificationsInboxModal: React.FC<NotificationsInboxModalProps> = ({
  open,
  notifications,
  emailProvider,
  canRetry,
  onClose,
  onRetryNotification,
  onOpenCompose,
}) => {
  const [filter, setFilter] = useState<NotificationFilter>('all');
  const [retryingId, setRetryingId] = useState<number | null>(null);

  const filtered = useMemo(() => {
    if (filter === 'in-app') return notifications.filter((n) => n.channel === 'in-app');
    if (filter === 'email') return notifications.filter((n) => n.channel === 'email');
    if (filter === 'failed') {
      return notifications.filter((n) => n.status === 'failed' || n.status === 'queued');
    }
    return notifications;
  }, [notifications, filter]);

  const inAppCount = useMemo(
    () => notifications.filter((n) => n.channel === 'in-app').length,
    [notifications],
  );
  const failedCount = useMemo(
    () => notifications.filter((n) => n.status === 'failed' || n.status === 'queued').length,
    [notifications],
  );

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/40 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="notification-inbox-title"
    >
      <div className="flex h-full w-full max-w-lg flex-col border-l border-[var(--fc-border)] bg-[var(--fc-surface)] shadow-xl">
        <div className="flex items-center justify-between border-b border-[var(--fc-border)] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <Bell className="h-4 w-4 text-[var(--fc-primary)]" />
            <div>
              <h2
                id="notification-inbox-title"
                className="font-display text-base font-semibold text-[var(--fc-text)]"
              >
                Notifications Inbox
              </h2>
              <p className="text-xs text-[var(--fc-muted)] tabular-nums">
                {inAppCount} in-app · {failedCount} failed/queued · {notifications.length} total
              </p>
            </div>
          </div>
          <Button size="sm" variant="ghost" onClick={onClose} aria-label="Close notifications inbox">
            <X className="h-4 w-4" />
          </Button>
        </div>

        {emailProvider && (!emailProvider.configured || emailProvider.usingSandboxSender) && (
          <div className="border-b border-[var(--fc-border)] bg-[var(--fc-surface-subtle)] px-5 py-3 text-xs text-[var(--fc-muted)]">
            {!emailProvider.configured ? (
              <span>
                Email dispatch is currently queued because neither <span className="font-mono">RESEND_API_KEY</span> nor Gmail SMTP (<span className="font-mono">GMAIL_USER</span> + <span className="font-mono">GMAIL_APP_PASSWORD</span>) is configured.
              </span>
            ) : emailProvider.ignoredPublicFromDomain ? (
              <span>
                Configured <span className="font-mono">EMAIL_FROM</span> domain (<span className="font-mono">{emailProvider.ignoredPublicFromDomain}</span>) cannot be verified in Resend, so ForgeCore automatically uses <span className="font-mono">{emailProvider.fromAddress}</span> (sandbox: delivers to your Resend account email). To email external recipients, verify a custom domain or configure Gmail SMTP (<span className="font-mono">GMAIL_USER</span> + <span className="font-mono">GMAIL_APP_PASSWORD</span>).
              </span>
            ) : (
              <span>
                Email sender <span className="font-mono">{emailProvider.fromAddress}</span> is in Resend sandbox mode — delivery to external recipients requires verifying a custom domain or configuring Gmail SMTP (<span className="font-mono">GMAIL_USER</span> + <span className="font-mono">GMAIL_APP_PASSWORD</span>).
              </span>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--fc-border)] px-5 py-3">
          <div className="flex items-center gap-1 rounded-lg bg-[var(--fc-surface-subtle)] p-1">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'in-app', label: 'In-App' },
                { id: 'email', label: 'Email' },
                { id: 'failed', label: 'Failed / Queued' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilter(tab.id)}
                className={`whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  filter === tab.id
                    ? 'bg-[var(--fc-surface)] text-[var(--fc-text)] shadow-2xs'
                    : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              onClose();
              onOpenCompose();
            }}
          >
            Compose & Settings
          </Button>
        </div>

        <div className="flex-1 divide-y divide-[var(--fc-border)] overflow-y-auto px-5">
          {filtered.length === 0 ? (
            <div className="py-12 text-center text-sm text-[var(--fc-muted)]">
              No notifications match the selected filter in this workspace.
            </div>
          ) : (
            filtered.map((n) => (
              <div key={n.id} className="space-y-1.5 py-3.5 text-xs">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold text-[var(--fc-text)]">{n.subject}</div>
                    <div className="mt-0.5 text-[var(--fc-muted)] tabular-nums">
                      <span>{n.channel}</span>
                      <span aria-hidden="true"> · </span>
                      <span>{n.recipient}</span>
                      <span aria-hidden="true"> · </span>
                      <span>
                        {new Date(n.createdAt).toLocaleString([], {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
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
                    {canRetry && (n.status === 'failed' || n.status === 'queued') && (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={retryingId === n.id}
                        onClick={async () => {
                          setRetryingId(n.id);
                          try {
                            await onRetryNotification(n.id);
                          } finally {
                            setRetryingId(null);
                          }
                        }}
                      >
                        <RefreshCw
                          className={`h-3 w-3 ${retryingId === n.id ? 'animate-spin' : ''}`}
                        />
                        {retryingId === n.id ? 'Retrying...' : 'Retry'}
                      </Button>
                    )}
                  </div>
                </div>
                {n.body && (
                  <p className="break-words text-[var(--fc-muted)] leading-relaxed">{n.body}</p>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
