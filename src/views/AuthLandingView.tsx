import React, { useRef, useState } from 'react';
import { ArrowRight, Check, Lock, Mail, Moon, Sun, UserPlus } from 'lucide-react';
import { ForgeCoreMark } from '../packages/forgecore-app-shell/index.tsx';
import { Button, ErrorBanner } from '../packages/forgecore-ui/index.tsx';

interface AuthLandingViewProps {
  darkMode: boolean;
  onToggleDarkMode: () => void;
  supabaseConfigured: boolean;
  authBusy: boolean;
  noticeMessage: string | null;
  errorState: { message: string; correlationId?: string } | null;
  onDismissError: () => void;
  onSignIn: (email: string, password: string) => Promise<void>;
  onSignUp: (email: string, password: string, fullName: string) => Promise<void>;
  onRequestPasswordReset: (email: string) => Promise<void>;
}

const PREVIEW_PROFILES = [
  {
    id: 'core',
    tab: 'Core Foundation',
    title: 'Shared Platform Layer',
    description:
      'Every application inherits tenant isolation, RBAC policy checks, audit trails, and outbox delivery without rewriting infrastructure.',
    packages: ['@forgecore/ui', '@forgecore/app-shell', '@forgecore/api-client'],
    permissions: ['orgs.manage', 'members.manage', 'roles.manage', 'audit.read'],
    sampleRows: [
      { key: 'ORG-01', label: 'Tenant isolation middleware', state: 'Verified' },
      { key: 'EVT-104', label: 'Transactional outbox dispatcher', state: 'At-least-once' },
      { key: 'AUD-892', label: 'Immutable correlation audit log', state: 'Active' },
    ],
  },
  {
    id: 'leadflow',
    tab: 'LeadFlow App',
    title: 'HVAC & Service Lead Pipeline',
    description:
      'Consumes ForgeCore packages while owning its own lead capture, estimator workflows, and domain permissions.',
    packages: ['forgecore-platform >= 1.0', '@forgecore/ui', '@forgecore/app-shell'],
    permissions: ['leads.create', 'leads.assign', 'records.write'],
    sampleRows: [
      { key: 'LD-410', label: 'Northside Plaza rooftop retrofit', state: 'Estimate sent' },
      { key: 'LD-411', label: 'Oakridge Medical chiller service', state: 'Qualified' },
      { key: 'LD-412', label: 'Harborview duct inspection', state: 'New' },
    ],
  },
  {
    id: 'hrflow',
    tab: 'HRFlow App',
    title: 'Employee & Leave Operations',
    description:
      'Runs on the exact same ForgeCore base with zero shared business code or cross-app coupling.',
    packages: ['forgecore-platform >= 1.0', '@forgecore/ui', '@forgecore/api-client'],
    permissions: ['employees.read', 'leave.approve', 'audit.read'],
    sampleRows: [
      { key: 'HR-208', label: 'Engineering onboarding checklist', state: 'In progress' },
      { key: 'HR-209', label: 'Annual leave approval request', state: 'Pending' },
      { key: 'HR-210', label: 'Q4 shift roster publication', state: 'Approved' },
    ],
  },
  {
    id: 'artcraft',
    tab: 'ArtCraft Studio',
    title: 'Creative Briefs & Client Proofing',
    description:
      'Power studio commissions, asset dimensions, palette notes, and client proofing stages inside an isolated creative workspace.',
    packages: ['forgecore-platform >= 1.0', '@forgecore/ui', '@forgecore/api-client'],
    permissions: ['artcraft.read', 'artcraft.create', 'artcraft.review', 'artcraft.publish'],
    sampleRows: [
      { key: 'AC-102', label: 'Solstice Coffee packaging suite', state: 'Client review' },
      { key: 'AC-103', label: 'Horizon Atelier brand identity', state: 'In production' },
      { key: 'AC-104', label: 'Autumn exhibition poster set', state: 'Approved' },
    ],
  },
];

export const AuthLandingView: React.FC<AuthLandingViewProps> = ({
  darkMode,
  onToggleDarkMode,
  supabaseConfigured,
  authBusy,
  noticeMessage,
  errorState,
  onDismissError,
  onSignIn,
  onSignUp,
  onRequestPasswordReset,
}) => {
  const [selectedId, setSelectedId] = useState('core');
  const [mode, setMode] = useState<'signin' | 'signup' | 'reset'>('signin');
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const emailInputRef = useRef<HTMLInputElement | null>(null);

  const activeProfile =
    PREVIEW_PROFILES.find((p) => p.id === selectedId) ?? PREVIEW_PROFILES[0];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim()) return;
    if (mode === 'reset') {
      await onRequestPasswordReset(email);
      return;
    }
    if (!password) return;
    if (mode === 'signin') {
      await onSignIn(email, password);
    } else {
      await onSignUp(email, password, fullName);
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-[var(--fc-bg)] text-[var(--fc-text)]">
      {/* Top Bar Contract: 3 zones */}
      <header className="flex h-16 items-center justify-between gap-8 border-b border-[var(--fc-border)] bg-[var(--fc-surface)] px-6 lg:px-10">
        <div className="flex items-center gap-2.5 whitespace-nowrap shrink-0">
          <ForgeCoreMark className="h-5 w-5 text-[var(--fc-text)]" />
          <span className="font-display text-lg font-bold tracking-tight">ForgeCore</span>
        </div>

        <nav className="hidden items-center gap-6 text-sm font-medium text-[var(--fc-muted)] md:flex">
          <span className="whitespace-nowrap shrink-0">Multi-Tenancy</span>
          <span className="whitespace-nowrap shrink-0">RBAC Engine</span>
          <span className="whitespace-nowrap shrink-0">Transactional Outbox</span>
          <span className="whitespace-nowrap shrink-0">Frontend SDK</span>
        </nav>

        <div className="flex items-center gap-2.5 shrink-0">
          <Button
            size="sm"
            variant="ghost"
            onClick={onToggleDarkMode}
            aria-label="Toggle color theme"
          >
            {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </Button>
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              setMode('signin');
              emailInputRef.current?.focus();
            }}
          >
            Sign In
            <ArrowRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      </header>

      {/* Main Split Grid */}
      <main className="mx-auto grid w-full max-w-[1360px] flex-1 grid-cols-1 items-stretch gap-10 px-6 py-10 lg:grid-cols-12 lg:px-10 lg:py-14">
        {/* Left Auth & Value Column */}
        <div className="flex flex-col justify-center space-y-6 lg:col-span-5">
          <div className="space-y-3.5">
            <div className="text-xs font-semibold tracking-wide text-[var(--fc-primary)]">
              Modular Business Application Platform
            </div>
            <h1 className="font-display text-4xl font-bold tracking-[-0.03em] text-[var(--fc-text)] sm:text-[2.65rem] sm:leading-[1.1] text-balance">
              One foundation for every business app you build.
            </h1>
            <p className="max-w-lg text-sm leading-relaxed text-[var(--fc-muted)]">
              Stop rebuilding organization management, RBAC, tenant isolation, audit logs, and
              event outboxes for every product. Provision your workspace and ship domain variations
              on top of a shared core.
            </p>
          </div>

          <ul className="space-y-2 text-sm text-[var(--fc-text)]">
            <li className="flex items-start gap-2.5">
              <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--fc-success)]" />
              <span>Supabase PostgreSQL storage with row-level &amp; route-level tenant isolation</span>
            </li>
            <li className="flex items-start gap-2.5">
              <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--fc-success)]" />
              <span>Extensible role templates and application-defined permission catalogs</span>
            </li>
            <li className="flex items-start gap-2.5">
              <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--fc-success)]" />
              <span>Reusable UI shell, typed API client, and transactional outbox dispatch</span>
            </li>
          </ul>

          {!supabaseConfigured && (
            <div className="rounded-xl border border-[var(--fc-warning)]/40 bg-[var(--fc-surface)] p-4 text-xs leading-relaxed text-[var(--fc-text)]">
              <div className="font-semibold text-[var(--fc-warning)]">
                Supabase connection required
              </div>
              <p className="mt-1 text-[var(--fc-muted)]">
                Run <span className="font-mono text-[var(--fc-text)]">supabase/migrations/001_forgecore_schema.sql</span> in
                your Supabase SQL Editor, then add{' '}
                <span className="font-mono text-[var(--fc-text)]">SUPABASE_URL</span>,{' '}
                <span className="font-mono text-[var(--fc-text)]">SUPABASE_ANON_KEY</span>, and{' '}
                <span className="font-mono text-[var(--fc-text)]">SUPABASE_SERVICE_ROLE_KEY</span>{' '}
                to your environment secrets.
              </p>
            </div>
          )}

          {noticeMessage && (
            <div className="rounded-xl border border-[var(--fc-primary)]/40 bg-[var(--fc-surface)] px-4 py-3 text-sm text-[var(--fc-text)]">
              {noticeMessage}
            </div>
          )}

          {errorState && (
            <ErrorBanner
              message={errorState.message}
              correlationId={errorState.correlationId}
              onDismiss={onDismissError}
            />
          )}

          <div className="rounded-2xl border border-[var(--fc-border-strong)] bg-[var(--fc-surface)] p-5 shadow-xs">
            <div className="mb-4 flex items-center gap-1 rounded-lg bg-[var(--fc-rail)] p-1">
              <button
                type="button"
                onClick={() => setMode('signin')}
                className={`flex-1 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                  mode === 'signin'
                    ? 'bg-[var(--fc-surface)] text-[var(--fc-text)] shadow-xs'
                    : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => setMode('signup')}
                className={`flex-1 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                  mode === 'signup'
                    ? 'bg-[var(--fc-surface)] text-[var(--fc-text)] shadow-xs'
                    : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                }`}
              >
                Create Account
              </button>
            </div>

            <form onSubmit={handleSubmit} className="space-y-3.5">
              {mode === 'signup' && (
                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--fc-muted)]">
                    Full Name
                  </label>
                  <input
                    type="text"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="Alex Morgan"
                    className="w-full rounded-lg border border-[var(--fc-border-strong)] bg-[var(--fc-bg)] px-3 py-2 text-sm text-[var(--fc-text)] outline-none focus:border-[var(--fc-primary)]"
                  />
                </div>
              )}

              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--fc-muted)]">
                  Work Email
                </label>
                <div className="relative">
                  <Mail className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-[var(--fc-muted)]" />
                  <input
                    ref={emailInputRef}
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@company.com"
                    className="w-full rounded-lg border border-[var(--fc-border-strong)] bg-[var(--fc-bg)] py-2 pl-9 pr-3 text-sm text-[var(--fc-text)] outline-none focus:border-[var(--fc-primary)]"
                  />
                </div>
              </div>

              {mode !== 'reset' && (
                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <label className="block text-xs font-medium text-[var(--fc-muted)]">
                      Password
                    </label>
                    {mode === 'signin' && (
                      <button
                        type="button"
                        onClick={() => setMode('reset')}
                        className="text-xs font-medium text-[var(--fc-primary)] hover:underline"
                      >
                        Forgot password?
                      </button>
                    )}
                  </div>
                  <div className="relative">
                    <Lock className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-[var(--fc-muted)]" />
                    <input
                      type="password"
                      required
                      minLength={10}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Minimum 10 characters"
                      className="w-full rounded-lg border border-[var(--fc-border-strong)] bg-[var(--fc-bg)] py-2 pl-9 pr-3 text-sm text-[var(--fc-text)] outline-none focus:border-[var(--fc-primary)]"
                    />
                  </div>
                </div>
              )}

              <Button
                type="submit"
                variant="primary"
                disabled={authBusy}
                className="w-full justify-center py-2.5"
              >
                {mode === 'signin' ? (
                  <>
                    <Lock className="h-4 w-4" />
                    {authBusy ? 'Signing in...' : 'Sign in to ForgeCore'}
                  </>
                ) : mode === 'signup' ? (
                  <>
                    <UserPlus className="h-4 w-4" />
                    {authBusy ? 'Creating account...' : 'Create workspace account'}
                  </>
                ) : (
                  <>
                    <Mail className="h-4 w-4" />
                    {authBusy ? 'Sending reset link...' : 'Send password reset email'}
                  </>
                )}
              </Button>

              {mode === 'reset' && (
                <button
                  type="button"
                  onClick={() => setMode('signin')}
                  className="w-full text-center text-xs font-medium text-[var(--fc-muted)] hover:text-[var(--fc-text)]"
                >
                  Back to Sign In
                </button>
              )}
            </form>

            <p className="mt-3 text-xs text-[var(--fc-muted)]">
              Automatically provisions your Base Workspace and LeadFlow Sandbox tenant on first sign-in.
            </p>
          </div>
        </div>

        {/* Right Interactive Architecture Workbench Preview */}
        <div className="flex flex-col justify-center lg:col-span-7">
          <div className="overflow-hidden rounded-2xl border border-[var(--fc-border-strong)] bg-[var(--fc-surface)] shadow-sm">
            {/* Interactive Variation Tabs */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--fc-border)] bg-[var(--fc-rail)] px-5 py-3">
              <div className="flex items-center gap-1 rounded-lg bg-[var(--fc-surface)] p-1 ring-1 ring-[var(--fc-border)]">
                {PREVIEW_PROFILES.map((profile) => (
                  <button
                    key={profile.id}
                    type="button"
                    onClick={() => setSelectedId(profile.id)}
                    className={`rounded-md px-3 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                      selectedId === profile.id
                        ? 'bg-[var(--fc-ink-cta)] text-[var(--fc-ink-cta-text)]'
                        : 'text-[var(--fc-muted)] hover:text-[var(--fc-text)]'
                    }`}
                  >
                    {profile.tab}
                  </button>
                ))}
              </div>
              <span className="font-mono text-xs text-[var(--fc-muted)]">/api/v1/tenants</span>
            </div>

            <div className="space-y-5 p-6">
              <div>
                <h2 className="font-display text-lg font-semibold text-[var(--fc-text)]">
                  {activeProfile.title}
                </h2>
                <p className="mt-1 text-sm text-[var(--fc-muted)]">{activeProfile.description}</p>
              </div>

              {/* Clean unboxed boundary specs */}
              <div className="grid grid-cols-1 gap-4 border-y border-[var(--fc-border)] py-4 sm:grid-cols-2">
                <div>
                  <div className="text-xs font-medium text-[var(--fc-muted)]">
                    Consumed Packages
                  </div>
                  <div className="mt-1.5 space-y-1 font-mono text-xs text-[var(--fc-text)]">
                    {activeProfile.packages.map((pkg) => (
                      <div key={pkg}>{pkg}</div>
                    ))}
                  </div>
                </div>
                <div>
                  <div className="text-xs font-medium text-[var(--fc-muted)]">
                    Registered Permissions
                  </div>
                  <div className="mt-1.5 font-mono text-xs leading-relaxed text-[var(--fc-primary)]">
                    {activeProfile.permissions.join(' · ')}
                  </div>
                </div>
              </div>

              {/* Crisp Data Rows Preview */}
              <div className="divide-y divide-[var(--fc-border)] rounded-xl border border-[var(--fc-border)]">
                {activeProfile.sampleRows.map((row) => (
                  <div
                    key={row.key}
                    className="flex items-center justify-between gap-4 px-4 py-2.5 text-sm"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="font-mono text-xs text-[var(--fc-muted)] shrink-0">
                        {row.key}
                      </span>
                      <span className="truncate font-medium text-[var(--fc-text)]">
                        {row.label}
                      </span>
                    </div>
                    <span className="text-xs font-medium text-[var(--fc-muted)] whitespace-nowrap shrink-0">
                      {row.state}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
};
