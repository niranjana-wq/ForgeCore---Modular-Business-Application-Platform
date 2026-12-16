import React from 'react';
import { Download, RefreshCw, Wifi, WifiOff } from 'lucide-react';
import { Button } from '../packages/forgecore-ui/index.tsx';

export const OfflineIndicator: React.FC<{
  isOffline: boolean;
  queuedCount: number;
  conflictsCount: number;
  onClick?: () => void;
}> = ({ isOffline, queuedCount, conflictsCount, onClick }) => {
  const toneClass = isOffline
    ? 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300'
    : conflictsCount > 0
      ? 'border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300'
      : 'border-[var(--fc-border)] bg-[var(--fc-surface)] text-[var(--fc-muted)]';

  const label = isOffline
    ? 'Offline'
    : conflictsCount > 0
      ? `${conflictsCount} Conflict${conflictsCount === 1 ? '' : 's'}`
      : queuedCount > 0
        ? `${queuedCount} Queued`
        : 'Online';

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`Sync status: ${label}`}
      className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium whitespace-nowrap transition-colors hover:text-[var(--fc-text)] ${toneClass}`}
    >
      {isOffline ? <WifiOff className="h-3.5 w-3.5 shrink-0" /> : <Wifi className="h-3.5 w-3.5 shrink-0" />}
      <span className="tabular-nums">{label}</span>
    </button>
  );
};

export const PWAInstallButton: React.FC<{
  canInstall: boolean;
  isInstalled: boolean;
  needRefresh: boolean;
  onInstall: () => void;
  onApplyUpdate: () => void;
}> = ({ canInstall, isInstalled, needRefresh, onInstall, onApplyUpdate }) => {
  if (needRefresh) {
    return (
      <Button size="sm" variant="primary" onClick={onApplyUpdate} aria-label="Update installed app">
        <RefreshCw className="h-3.5 w-3.5" />
        <span className="hidden sm:inline">Update App</span>
      </Button>
    );
  }
  if (!canInstall || isInstalled) return null;
  return (
    <Button size="sm" variant="secondary" onClick={onInstall} aria-label="Install ForgeCore App">
      <Download className="h-3.5 w-3.5" />
      <span className="hidden sm:inline">Install App</span>
    </Button>
  );
};
