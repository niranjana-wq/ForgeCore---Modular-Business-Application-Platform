import React from 'react';
import { AlertCircle, CheckCircle2, Clock } from 'lucide-react';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'accent' | 'secondary' | 'danger' | 'ghost';
  size?: 'sm' | 'md';
}

export const Button: React.FC<ButtonProps> = ({
  variant = 'secondary',
  size = 'md',
  className = '',
  children,
  ...props
}) => {
  const base =
    'inline-flex items-center justify-center gap-2 rounded-lg font-medium whitespace-nowrap shrink-0 transition-all duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--fc-primary)] disabled:opacity-50 disabled:cursor-not-allowed active:scale-[0.99]';

  const sizes = {
    sm: 'min-h-[34px] px-3 py-1.5 text-xs',
    md: 'min-h-[38px] px-4 py-2 text-sm',
  };

  const variants = {
    primary:
      'bg-[var(--fc-ink-cta)] text-[var(--fc-ink-cta-text)] hover:bg-[var(--fc-ink-cta-hover)] shadow-xs',
    accent:
      'bg-[var(--fc-primary)] text-white dark:text-[#09090B] hover:bg-[var(--fc-primary-hover)] shadow-xs',
    secondary:
      'border border-[var(--fc-border-strong)] bg-[var(--fc-surface)] text-[var(--fc-text)] hover:bg-[var(--fc-surface-subtle)]',
    danger:
      'border border-[var(--fc-error)]/30 bg-[var(--fc-surface)] text-[var(--fc-error)] hover:bg-[var(--fc-error)]/10',
    ghost: 'text-[var(--fc-muted)] hover:bg-[var(--fc-surface-subtle)] hover:text-[var(--fc-text)]',
  };

  return (
    <button
      type={props.type ?? 'button'}
      className={`${base} ${sizes[size]} ${variants[variant]} ${className}`}
      {...props}
    >
      {children}
    </button>
  );
};

export const Input: React.FC<React.InputHTMLAttributes<HTMLInputElement>> = ({
  className = '',
  ...props
}) => (
  <input
    className={`min-h-[38px] w-full rounded-lg border border-[var(--fc-border-strong)] bg-[var(--fc-surface)] px-3 py-1.5 text-sm text-[var(--fc-text)] placeholder:text-[var(--fc-muted)]/70 focus-visible:border-[var(--fc-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fc-primary)]/20 ${className}`}
    {...props}
  />
);

export const Select: React.FC<React.SelectHTMLAttributes<HTMLSelectElement>> = ({
  className = '',
  children,
  ...props
}) => (
  <select
    className={`min-h-[38px] rounded-lg border border-[var(--fc-border-strong)] bg-[var(--fc-surface)] px-3 py-1.5 text-sm text-[var(--fc-text)] focus-visible:border-[var(--fc-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fc-primary)]/20 ${className}`}
    {...props}
  >
    {children}
  </select>
);

export const Surface: React.FC<{ children: React.ReactNode; className?: string }> = ({
  children,
  className = '',
}) => (
  <div
    className={`rounded-xl border border-[var(--fc-border)] bg-[var(--fc-surface)] p-5 ${className}`}
  >
    {children}
  </div>
);

export interface MetricItem {
  label: string;
  value: string | number;
  hint: string;
  onAction?: () => void;
  actionLabel?: string;
}

export const MetricStrip: React.FC<{ items: MetricItem[] }> = ({ items }) => (
  <div className="grid grid-cols-1 divide-y divide-[var(--fc-border)] overflow-hidden rounded-xl border border-[var(--fc-border)] bg-[var(--fc-surface)] sm:grid-cols-2 sm:divide-x sm:divide-y-0 lg:grid-cols-4">
    {items.map((item) => (
      <div key={item.label} className="flex flex-col justify-between p-4 sm:p-5">
        <div>
          <div className="text-xs font-medium text-[var(--fc-muted)]">{item.label}</div>
          <div className="mt-1.5 font-display text-2xl font-semibold tracking-tight text-[var(--fc-text)] tabular-nums">
            {item.value}
          </div>
        </div>
        <div className="mt-3 flex items-center justify-between gap-2 text-xs">
          <span className="text-[var(--fc-muted)]">{item.hint}</span>
          {item.onAction && item.actionLabel && (
            <button
              type="button"
              onClick={item.onAction}
              className="font-medium text-[var(--fc-primary)] hover:underline whitespace-nowrap shrink-0"
            >
              {item.actionLabel}
            </button>
          )}
        </div>
      </div>
    ))}
  </div>
);

export const SectionHeader: React.FC<{
  title: string;
  description?: string;
  action?: React.ReactNode;
}> = ({ title, description, action }) => (
  <div className="flex flex-wrap items-end justify-between gap-4 pb-2">
    <div className="space-y-1">
      <h1 className="font-display text-2xl font-semibold tracking-[-0.02em] text-[var(--fc-text)] text-balance">
        {title}
      </h1>
      {description && <p className="max-w-2xl text-sm text-[var(--fc-muted)]">{description}</p>}
    </div>
    {action && <div className="flex items-center gap-2 shrink-0">{action}</div>}
  </div>
);

export const StatusLabel: React.FC<{
  tone: 'success' | 'warning' | 'error' | 'neutral';
  label: string;
}> = ({ tone, label }) => {
  const colorClass =
    tone === 'success'
      ? 'text-[var(--fc-success)]'
      : tone === 'warning'
        ? 'text-[var(--fc-warning)]'
        : tone === 'error'
          ? 'text-[var(--fc-error)]'
          : 'text-[var(--fc-muted)]';

  const Icon =
    tone === 'success' ? CheckCircle2 : tone === 'error' ? AlertCircle : Clock;

  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium capitalize ${colorClass}`}>
      <Icon className="h-3.5 w-3.5 shrink-0" />
      <span>{label}</span>
    </span>
  );
};

export const EmptyState: React.FC<{
  title: string;
  description: string;
  action?: React.ReactNode;
}> = ({ title, description, action }) => (
  <div className="rounded-xl border border-[var(--fc-border)] bg-[var(--fc-surface)] px-6 py-12 text-center">
    <h3 className="text-sm font-semibold text-[var(--fc-text)]">{title}</h3>
    <p className="mx-auto mt-1 max-w-md text-sm text-[var(--fc-muted)]">{description}</p>
    {action && <div className="mt-4 flex justify-center">{action}</div>}
  </div>
);

export const ErrorBanner: React.FC<{
  message: string;
  correlationId?: string;
  onDismiss?: () => void;
}> = ({ message, correlationId, onDismiss }) => (
  <div
    role="alert"
    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--fc-error)]/30 bg-[var(--fc-error)]/5 px-4 py-3 text-sm text-[var(--fc-error)]"
  >
    <div className="flex items-center gap-2">
      <AlertCircle className="h-4 w-4 shrink-0" />
      <span>{message}</span>
      {correlationId && (
        <span className="font-mono text-xs text-[var(--fc-muted)]">
          Ref {correlationId.slice(0, 8)}
        </span>
      )}
    </div>
    {onDismiss && (
      <Button size="sm" variant="ghost" onClick={onDismiss}>
        Dismiss
      </Button>
    )}
  </div>
);

export const NoticeBanner: React.FC<{
  tone?: 'warning' | 'success' | 'info';
  message: string;
  action?: React.ReactNode;
  onDismiss?: () => void;
}> = ({ tone = 'warning', message, action, onDismiss }) => {
  const toneStyles =
    tone === 'success'
      ? 'border-[var(--fc-success)]/30 bg-[var(--fc-success)]/5 text-[var(--fc-success)]'
      : tone === 'info'
        ? 'border-[var(--fc-primary)]/30 bg-[var(--fc-primary)]/5 text-[var(--fc-text)]'
        : 'border-[var(--fc-warning)]/40 bg-[var(--fc-warning)]/5 text-[var(--fc-warning)]';

  const Icon = tone === 'success' ? CheckCircle2 : tone === 'info' ? Clock : AlertCircle;

  return (
    <div
      role={tone === 'warning' ? 'alert' : 'status'}
      className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${toneStyles}`}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Icon className="h-4 w-4 shrink-0" />
        <span className="break-words">{message}</span>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        {action}
        {onDismiss && (
          <Button size="sm" variant="ghost" onClick={onDismiss}>
            Dismiss
          </Button>
        )}
      </div>
    </div>
  );
};

export const LoadingRows: React.FC<{ count?: number }> = ({ count = 4 }) => (
  <div className="space-y-2 rounded-xl border border-[var(--fc-border)] bg-[var(--fc-surface)] p-4">
    {Array.from({ length: count }).map((_, idx) => (
      <div
        key={idx}
        className="h-10 w-full animate-pulse rounded-lg bg-[var(--fc-surface-subtle)]"
      />
    ))}
  </div>
);
