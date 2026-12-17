import React, { useState } from 'react';
import { Menu, Moon, Sun, X, LogOut, ChevronsUpDown } from 'lucide-react';
import { Button } from '../forgecore-ui/index.tsx';
import type { MembershipSummary } from '../forgecore-api-client/index.ts';

export interface ShellNavItem {
  id: string;
  label: string;
  icon: React.FC<{ className?: string }>;
}

export const ForgeCoreMark: React.FC<{ className?: string }> = ({ className = 'h-6 w-6' }) => (
  <svg viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
    <rect x="2" y="2" width="9" height="9" rx="2" fill="currentColor" />
    <rect x="13" y="2" width="9" height="9" rx="2" stroke="currentColor" strokeWidth="2" />
    <rect x="2" y="13" width="9" height="9" rx="2" stroke="currentColor" strokeWidth="2" />
    <rect x="13" y="13" width="9" height="9" rx="2" fill="#2563EB" />
  </svg>
);

interface AppShellProps {
  brandName: string;
  sectionLabel: string;
  navItems: ShellNavItem[];
  activeNavId: string;
  onSelectNav: (id: string) => void;
  memberships: MembershipSummary[];
  activeOrgId: number | null;
  onSelectOrg: (orgId: number) => void;
  userEmail: string;
  darkMode: boolean;
  onToggleDarkMode: () => void;
  workspaceTenantLabel?: string;
  primaryAction?: React.ReactNode;
  onSignOut: () => void;
  children: React.ReactNode;
}

export const AppShell: React.FC<AppShellProps> = ({
  brandName,
  sectionLabel,
  navItems,
  activeNavId,
  onSelectNav,
  memberships,
  activeOrgId,
  onSelectOrg,
  userEmail,
  darkMode,
  onToggleDarkMode,
  workspaceTenantLabel = 'Workspace Tenant',
  primaryAction,
  onSignOut,
  children,
}) => {
  const [mobileOpen, setMobileOpen] = useState(false);

  const activeMembership = memberships.find((m) => m.organizationId === activeOrgId);

  return (
    <div className="flex min-h-screen bg-[var(--fc-bg)] text-[var(--fc-text)]">
      {/* Left Navigation Rail */}
      <aside
        className={`${
          mobileOpen ? 'fixed inset-y-0 left-0 z-50 flex' : 'hidden lg:flex'
        } w-[252px] shrink-0 flex-col justify-between border-r border-[var(--fc-border)] bg-[var(--fc-rail)]`}
      >
        <div className="space-y-5 p-4">
          <div className="flex items-center justify-between px-1">
            <div className="flex items-center gap-2.5">
              <ForgeCoreMark className="h-5 w-5 text-[var(--fc-text)]" />
              <span className="font-display text-base font-bold tracking-tight text-[var(--fc-text)] whitespace-nowrap">
                {brandName}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setMobileOpen(false)}
              aria-label="Close navigation"
              className="rounded-lg p-1.5 text-[var(--fc-muted)] lg:hidden"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Organization Switcher */}
          <div className="rounded-xl border border-[var(--fc-border)] bg-[var(--fc-surface)] p-2.5 shadow-2xs">
            <label
              htmlFor="org-switcher"
              className="block px-1 text-[11px] font-medium text-[var(--fc-muted)]"
            >
              {workspaceTenantLabel}
            </label>
            <div className="relative mt-1 flex items-center">
              <select
                id="org-switcher"
                value={activeOrgId ?? ''}
                onChange={(e) => onSelectOrg(Number(e.target.value))}
                className="w-full appearance-none rounded-md bg-transparent py-1 pr-6 pl-1 text-sm font-semibold text-[var(--fc-text)] outline-none"
              >
                {memberships.map((m) => (
                  <option
                    key={m.organizationId}
                    value={m.organizationId}
                    className="bg-[var(--fc-surface)] text-[var(--fc-text)]"
                  >
                    {m.organizationName}
                  </option>
                ))}
              </select>
              <ChevronsUpDown className="pointer-events-none absolute right-1 h-3.5 w-3.5 text-[var(--fc-muted)]" />
            </div>
            {activeMembership && (
              <div className="mt-1 px-1 text-[11px] text-[var(--fc-muted)]">
                <span className="capitalize">{activeMembership.appProfile}</span>
                <span aria-hidden="true"> · </span>
                <span>{activeMembership.roles.join(', ') || 'Member'}</span>
              </div>
            )}
          </div>

          {/* Navigation */}
          <nav className="space-y-0.5" aria-label="Primary navigation">
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive = item.id === activeNavId;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    onSelectNav(item.id);
                    setMobileOpen(false);
                  }}
                  className={`flex min-h-[38px] w-full items-center gap-2.5 rounded-lg px-3 py-1.5 text-left text-sm font-medium whitespace-nowrap transition-all duration-150 ${
                    isActive
                      ? 'bg-[var(--fc-surface)] text-[var(--fc-text)] shadow-2xs ring-1 ring-[var(--fc-border)]'
                      : 'text-[var(--fc-muted)] hover:bg-[var(--fc-surface)]/50 hover:text-[var(--fc-text)]'
                  }`}
                >
                  <Icon
                    className={`h-4 w-4 shrink-0 ${
                      isActive ? 'text-[var(--fc-primary)]' : 'text-[var(--fc-muted)]'
                    }`}
                  />
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        {/* Account Footer */}
        <div className="space-y-2.5 border-t border-[var(--fc-border)] p-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--fc-ink-cta)] text-xs font-semibold text-[var(--fc-ink-cta-text)]">
              {userEmail.slice(0, 1).toUpperCase()}
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-medium text-[var(--fc-text)]">{userEmail}</div>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="secondary"
              onClick={onToggleDarkMode}
              className="flex-1"
              aria-label="Toggle color theme"
            >
              {darkMode ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
              <span>{darkMode ? 'Light' : 'Dark'}</span>
            </Button>
            <Button size="sm" variant="secondary" onClick={onSignOut} aria-label="Sign out">
              <LogOut className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </aside>

      {/* Workspace Content Column */}
      <div className="flex min-w-0 flex-1 flex-col overflow-x-clip">
        <header className="sticky top-0 z-30 flex min-h-14 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-[var(--fc-border)] bg-[var(--fc-surface)]/90 px-3 py-2 backdrop-blur-sm sm:flex-nowrap sm:gap-6 sm:px-6">
          <div className="flex min-w-0 flex-1 items-center gap-2.5 sm:gap-3">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              aria-label="Open navigation"
              className="inline-flex min-h-[36px] min-w-[36px] shrink-0 items-center justify-center rounded-lg border border-[var(--fc-border)] lg:hidden"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="flex min-w-0 items-center gap-2 truncate text-sm whitespace-nowrap">
              <span className="truncate text-[var(--fc-muted)]">
                {activeMembership?.organizationName ?? brandName}
              </span>
              <span className="shrink-0 text-[var(--fc-muted)]/60" aria-hidden="true">
                /
              </span>
              <span className="truncate font-semibold text-[var(--fc-text)]">{sectionLabel}</span>
            </div>
          </div>

          <div className="flex max-w-full flex-wrap items-center justify-end gap-1.5 sm:shrink-0 sm:gap-2">
            {primaryAction}
          </div>
        </header>

        <main className="mx-auto w-full min-w-0 max-w-[1200px] flex-1 px-4 py-5 pb-20 md:px-6 md:py-7 lg:pb-7">
          {children}
        </main>

        {/* Mobile Bottom Quick Nav */}
        <nav
          aria-label="Mobile quick navigation"
          className="fixed inset-x-0 bottom-0 z-30 flex h-14 items-center justify-around border-t border-[var(--fc-border)] bg-[var(--fc-surface)]/95 px-2 backdrop-blur-sm md:hidden"
        >
          {navItems.slice(0, 5).map((item) => {
            const Icon = item.icon;
            const isActive = item.id === activeNavId;
            return (
              <button
                key={`mob-${item.id}`}
                type="button"
                onClick={() => onSelectNav(item.id)}
                className={`flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 py-1 text-[10px] font-medium ${
                  isActive ? 'text-[var(--fc-primary)]' : 'text-[var(--fc-muted)]'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="max-w-full truncate px-1">{item.label}</span>
              </button>
            );
          })}
        </nav>
      </div>
    </div>
  );
};
