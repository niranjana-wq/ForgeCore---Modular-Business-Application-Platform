import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import type { User } from '@supabase/supabase-js';
import {
  Activity,
  Building2,
  KeyRound,
  Layers,
  LayoutDashboard,
  RefreshCw,
  ShieldCheck,
  UserCog,
} from 'lucide-react';
import {
  initSupabaseClient,
  logOut,
  requestPasswordReset,
  signInWithEmail,
  signUpWithEmail,
  updateAccountPassword,
} from './lib/supabase.ts';
import type { TenantQuotas, VariationFieldSpec } from './apps/variations/registry.ts';
import {
  forgeCoreClient,
  ForgeCoreApiError,
  type AuditLogEntry,
  type IntegrationEntry,
  type MembershipSummary,
  type NotificationEntry,
  type OrganizationMember,
  type OutboxEventEntry,
  type PermissionDefinition,
  type RoleDefinition,
  type SecurityCheckResult,
  type TenantApiKey,
  type TenantModule,
  type TenantRecord,
} from './packages/forgecore-api-client/index.ts';
import { Button, ErrorBanner, LoadingRows } from './packages/forgecore-ui/index.tsx';
import { AppShell, type ShellNavItem } from './packages/forgecore-app-shell/index.tsx';
const AuthLandingView = lazy(() =>
  import('./views/AuthLandingView.tsx').then((m) => ({ default: m.AuthLandingView })),
);
const OverviewView = lazy(() =>
  import('./views/OverviewView.tsx').then((m) => ({ default: m.OverviewView })),
);
const OrganizationsView = lazy(() =>
  import('./views/OrganizationsView.tsx').then((m) => ({ default: m.OrganizationsView })),
);
const AccessControlView = lazy(() =>
  import('./views/AccessControlView.tsx').then((m) => ({ default: m.AccessControlView })),
);
const RecordsVariationView = lazy(() =>
  import('./views/RecordsVariationView.tsx').then((m) => ({ default: m.RecordsVariationView })),
);
const OutboxIntegrationsView = lazy(() =>
  import('./views/OutboxIntegrationsView.tsx').then((m) => ({ default: m.OutboxIntegrationsView })),
);
const AuditSecurityView = lazy(() =>
  import('./views/AuditSecurityView.tsx').then((m) => ({ default: m.AuditSecurityView })),
);
const AccountSettingsView = lazy(() =>
  import('./views/AccountSettingsView.tsx').then((m) => ({ default: m.AccountSettingsView })),
);

type NavId = 'overview' | 'organizations' | 'access' | 'records' | 'outbox' | 'security' | 'account';

const NAV_ITEMS: ShellNavItem[] = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'organizations', label: 'Organizations', icon: Building2 },
  { id: 'access', label: 'Roles & Permissions', icon: KeyRound },
  { id: 'records', label: 'Variations & Records', icon: Layers },
  { id: 'outbox', label: 'Outbox & Adapters', icon: Activity },
  { id: 'security', label: 'Audit & Security', icon: ShieldCheck },
  { id: 'account', label: 'Account Settings', icon: UserCog },
];

export function App() {
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [userDisplayName, setUserDisplayName] = useState('');
  const [authReady, setAuthReady] = useState(false);
  const [supabaseConfigured, setSupabaseConfigured] = useState(true);
  const [authBusy, setAuthBusy] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [recoveryNotice, setRecoveryNotice] = useState<string | null>(null);

  const [isOffline, setIsOffline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? !navigator.onLine : false,
  );
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    if (typeof window !== 'undefined' && window.matchMedia) {
      return window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
    return false;
  });

  const [activeNav, setActiveNav] = useState<NavId>('overview');
  const [memberships, setMemberships] = useState<MembershipSummary[]>([]);
  const [activeOrgId, setActiveOrgId] = useState<number | null>(null);
  const [loadingTenant, setLoadingTenant] = useState(false);
  const [errorState, setErrorState] = useState<{ message: string; correlationId?: string } | null>(
    null,
  );

  // Tenant-scoped platform state
  const [members, setMembers] = useState<OrganizationMember[]>([]);
  const [roles, setRoles] = useState<RoleDefinition[]>([]);
  const [permissions, setPermissions] = useState<PermissionDefinition[]>([]);
  const [modules, setModules] = useState<TenantModule[]>([]);
  const [records, setRecords] = useState<TenantRecord[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [outbox, setOutbox] = useState<OutboxEventEntry[]>([]);
  const [notifications, setNotifications] = useState<NotificationEntry[]>([]);
  const [integrations, setIntegrations] = useState<IntegrationEntry[]>([]);
  const [apiKeys, setApiKeys] = useState<TenantApiKey[]>([]);
  const [apiKeysMigrationRequired, setApiKeysMigrationRequired] = useState(false);
  const [securityResult, setSecurityResult] = useState<SecurityCheckResult | null>(null);

  useEffect(() => {
    const onOnline = () => setIsOffline(false);
    const onOffline = () => setIsOffline(true);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) root.classList.add('dark');
    else root.classList.remove('dark');
  }, [darkMode]);

  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | undefined;
    let isConfigured = false;

    const syncUser = (nextUser: User | null) => {
      setAuthUser((prev) => {
        if (!prev && !nextUser) return prev;
        if (prev && nextUser && prev.id === nextUser.id && prev.email === nextUser.email) {
          return prev;
        }
        return nextUser;
      });
    };

    const bootstrapAuth = async (forceRefresh = false) => {
      try {
        const { client, configured } = await initSupabaseClient(forceRefresh);
        if (!active) return;
        isConfigured = configured;
        setSupabaseConfigured(configured);

        if (!client) {
          setAuthReady(true);
          return;
        }

        const { data } = await client.auth.getSession();
        if (!active) return;
        syncUser(data.session?.user ?? null);
        setAuthReady(true);

        if (!unsubscribe) {
          const { data: listener } = client.auth.onAuthStateChange((event, session) => {
            if (!active) return;
            syncUser(session?.user ?? null);
            setAuthReady(true);
            if (event === 'PASSWORD_RECOVERY') {
              setActiveNav('account');
              setRecoveryNotice('Recovery session verified. Set a new password below.');
            }
          });
          unsubscribe = () => listener.subscription.unsubscribe();
        }
      } catch (err) {
        if (!active) return;
        setAuthReady(true);
        setErrorState({
          message: err instanceof Error ? err.message : 'Unable to initialize authentication.',
        });
      }
    };

    bootstrapAuth();

    const handleFocus = () => {
      if (!isConfigured) {
        bootstrapAuth(true);
      }
    };
    window.addEventListener('focus', handleFocus);

    return () => {
      active = false;
      window.removeEventListener('focus', handleFocus);
      unsubscribe?.();
    };
  }, []);

  const handleApiError = useCallback((err: unknown) => {
    if (err instanceof ForgeCoreApiError) {
      setErrorState({ message: err.message, correlationId: err.correlationId });
    } else if (err instanceof Error) {
      setErrorState({ message: err.message });
    } else {
      setErrorState({ message: 'An unexpected error occurred.' });
    }
  }, []);

  const loadTenantBundle = useCallback(
    async (orgId: number) => {
      forgeCoreClient.setOrganizationId(orgId);
      setLoadingTenant(true);
      setErrorState(null);
      try {
        const [membersRes, rolesRes, modulesRes, recordsRes] = await Promise.all([
          forgeCoreClient.getMemberships(),
          forgeCoreClient.getRoles(),
          forgeCoreClient.getModules(),
          forgeCoreClient.getRecords(),
        ]);

        const [auditRes, outboxRes, notifRes, intRes, apiKeysRes] = await Promise.all([
          forgeCoreClient.getAuditLogs(),
          forgeCoreClient.getOutbox(),
          forgeCoreClient.getNotifications(),
          forgeCoreClient.getIntegrations(),
          forgeCoreClient.getApiKeys().catch(() => ({ apiKeys: [], migrationRequired: false })),
        ]);

        setMembers(membersRes.memberships);
        setRoles(rolesRes.roles);
        setPermissions(rolesRes.permissions);
        setModules(modulesRes.modules);
        setRecords(recordsRes.records);
        setAuditLogs(auditRes.auditLogs);
        setOutbox(outboxRes.events);
        setNotifications(notifRes.notifications);
        setIntegrations(intRes.integrations);
        setApiKeys(apiKeysRes.apiKeys);
        setApiKeysMigrationRequired(apiKeysRes.migrationRequired);
      } catch (err) {
        handleApiError(err);
      } finally {
        setLoadingTenant(false);
      }
    },
    [handleApiError],
  );

  const loadAuthenticatedContext = useCallback(
    async (preferredOrgId?: number) => {
      try {
        const me = await forgeCoreClient.getMe();
        setMemberships(me.memberships);
        if (me.user?.displayName) {
          setUserDisplayName(me.user.displayName);
        }
        const chosen =
          me.memberships.find((m) => m.organizationId === preferredOrgId) ??
          me.memberships.find((m) => m.status === 'active') ??
          me.memberships[0];

        if (chosen) {
          setActiveOrgId(chosen.organizationId);
          await loadTenantBundle(chosen.organizationId);
        }
      } catch (err) {
        handleApiError(err);
      }
    },
    [handleApiError, loadTenantBundle],
  );

  const authUserId = authUser?.id ?? null;

  useEffect(() => {
    if (authUserId) {
      loadAuthenticatedContext();
    } else {
      forgeCoreClient.setOrganizationId(null);
      setMemberships([]);
      setActiveOrgId(null);
    }
  }, [authUserId, loadAuthenticatedContext]);

  const activeMembership = useMemo(
    () => memberships.find((m) => m.organizationId === activeOrgId) ?? null,
    [memberships, activeOrgId],
  );

  const handleSignIn = async (email: string, password: string) => {
    setErrorState(null);
    setAuthNotice(null);
    setAuthBusy(true);
    try {
      const user = await signInWithEmail(email, password);
      setSupabaseConfigured(true);
      setAuthUser(user);
    } catch (err) {
      handleApiError(err);
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSignUp = async (email: string, password: string, fullName: string) => {
    setErrorState(null);
    setAuthNotice(null);
    setAuthBusy(true);
    try {
      const res = await signUpWithEmail(email, password, fullName);
      setSupabaseConfigured(true);
      if (res.session?.user) {
        setAuthUser(res.session.user);
      } else if (res.needsEmailConfirmation) {
        setAuthNotice(
          'Account created. Please check your email inbox to confirm your address before signing in.',
        );
      }
    } catch (err) {
      handleApiError(err);
    } finally {
      setAuthBusy(false);
    }
  };

  const handleRequestPasswordReset = async (email: string) => {
    setErrorState(null);
    setAuthNotice(null);
    setAuthBusy(true);
    try {
      await requestPasswordReset(email);
      setAuthNotice('Password reset instructions sent if an account exists for that email.');
    } catch (err) {
      handleApiError(err);
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSelectOrg = async (orgId: number) => {
    setActiveOrgId(orgId);
    setSecurityResult(null);
    await loadTenantBundle(orgId);
  };

  const handleCreateOrg = async (name: string, appProfile: string) => {
    try {
      const res = await forgeCoreClient.createOrganization({ name, appProfile });
      await loadAuthenticatedContext(res.organization.id);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleUpdateOrg = async (name: string, appProfile: string, quotas: TenantQuotas) => {
    try {
      await forgeCoreClient.updateOrganization({ name, appProfile, quotas });
      if (activeOrgId) await loadAuthenticatedContext(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleInviteMember = async (email: string, displayName: string, roleId?: number) => {
    try {
      await forgeCoreClient.inviteMember({ email, displayName, roleId });
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleChangeMemberStatus = async (
    membershipId: number,
    status: 'active' | 'invited' | 'suspended',
  ) => {
    try {
      await forgeCoreClient.updateMembershipStatus(membershipId, status);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleChangeMemberRole = async (membershipId: number, roleId: number) => {
    try {
      await forgeCoreClient.updateMembershipRoles(membershipId, [roleId]);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleRemoveMember = async (membershipId: number) => {
    try {
      await forgeCoreClient.removeMembership(membershipId);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleCreateRole = async (name: string, description: string, permissionIds: number[]) => {
    try {
      await forgeCoreClient.createRole({ name, description, permissionIds });
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleUpdateRole = async (
    roleId: number,
    payload: { name: string; description: string; permissionIds: number[] },
  ) => {
    try {
      await forgeCoreClient.updateRole(roleId, payload);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleDeleteRole = async (roleId: number) => {
    try {
      await forgeCoreClient.deleteRole(roleId);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleRegisterPermission = async (key: string, scope: string, description: string) => {
    try {
      await forgeCoreClient.registerPermission({ key, scope, description });
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleToggleModule = async (moduleKey: string, enabled: boolean) => {
    try {
      await forgeCoreClient.setModuleEnabled(moduleKey, enabled);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleCreateModule = async (payload: {
    appName: string;
    recordNoun: string;
    domainSummary?: string;
    statuses: string[];
    supportsPipelineBoard: boolean;
    boardLabel?: string;
  }) => {
    try {
      await forgeCoreClient.createModule(payload);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleSaveModuleSchema = async (
    moduleKey: string,
    payload: {
      customFields?: VariationFieldSpec[];
      statuses?: string[];
      supportsPipelineBoard?: boolean;
      boardLabel?: string;
    },
  ) => {
    try {
      await forgeCoreClient.saveModuleSchema(moduleKey, payload);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleCreateRecord = async (payload: {
    moduleKey: string;
    title: string;
    status: string;
    dataJson: Record<string, unknown>;
  }) => {
    try {
      await forgeCoreClient.createRecord(payload);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleUpdateRecord = async (
    id: number,
    payload: { title?: string; status?: string; dataJson?: Record<string, unknown> },
  ) => {
    try {
      await forgeCoreClient.updateRecord(id, payload);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleUpdateRecordStatus = async (id: number, status: string) => {
    await handleUpdateRecord(id, { status });
  };

  const handleDeleteRecord = async (id: number) => {
    try {
      await forgeCoreClient.deleteRecord(id);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleDispatchOutbox = async (simulateFailure: boolean) => {
    try {
      await forgeCoreClient.dispatchOutbox(simulateFailure);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleRetryOutboxEvent = async (id: number) => {
    try {
      await forgeCoreClient.retryOutboxEvent(id);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleSendNotification = async (payload: {
    channel: 'in-app' | 'email';
    recipient: string;
    subject: string;
    body: string;
  }) => {
    try {
      await forgeCoreClient.sendNotification(payload);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleRegisterIntegration = async (adapterKey: string, endpoint: string) => {
    try {
      await forgeCoreClient.registerIntegration({ adapterKey, endpoint });
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleTestIntegration = async (integrationId: number) => {
    try {
      await forgeCoreClient.testIntegration(integrationId);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleExportData = async (format: 'json' | 'csv') => {
    try {
      const exported = await forgeCoreClient.exportTenantData(format);
      const blob = new Blob([exported.content], { type: exported.mimeType });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = exported.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleImportData = async (payload: { records: unknown[]; modules?: unknown[] }) => {
    try {
      const result = await forgeCoreClient.importTenantData(payload);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
      return result;
    } catch (err) {
      handleApiError(err);
      return null;
    }
  };

  const handleUpdateProfile = async (displayName: string) => {
    try {
      const res = await forgeCoreClient.updateProfile(displayName);
      setUserDisplayName(res.user.displayName);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleUpdatePassword = async (newPassword: string) => {
    await updateAccountPassword(newPassword);
    setRecoveryNotice(null);
  };

  const handleCreateApiKey = async (payload: { name: string; permissions: string[] }) => {
    try {
      const res = await forgeCoreClient.createApiKey(payload);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
      return res;
    } catch (err) {
      handleApiError(err);
      return null;
    }
  };

  const handleRevokeApiKey = async (keyId: number) => {
    try {
      await forgeCoreClient.revokeApiKey(keyId);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleRunSecurityCheck = async () => {
    try {
      const res = await forgeCoreClient.runSecurityCheck();
      setSecurityResult(res);
    } catch (err) {
      handleApiError(err);
    }
  };

  if (!authReady) {
    return (
      <div className="mx-auto max-w-xl p-8">
        <LoadingRows count={4} />
      </div>
    );
  }

  if (!authUser) {
    return (
      <Suspense fallback={<div className="mx-auto max-w-xl p-8"><LoadingRows count={4} /></div>}>
        <AuthLandingView
          darkMode={darkMode}
          onToggleDarkMode={() => setDarkMode((d) => !d)}
          supabaseConfigured={supabaseConfigured}
          authBusy={authBusy}
          noticeMessage={authNotice}
          errorState={errorState}
          onDismissError={() => setErrorState(null)}
          onSignIn={handleSignIn}
          onSignUp={handleSignUp}
          onRequestPasswordReset={handleRequestPasswordReset}
        />
      </Suspense>
    );
  }

  const activeNavLabel = NAV_ITEMS.find((item) => item.id === activeNav)?.label ?? 'Overview';

  return (
    <AppShell
      brandName="ForgeCore"
      sectionLabel={activeNavLabel}
      navItems={NAV_ITEMS}
      activeNavId={activeNav}
      onSelectNav={(id) => setActiveNav(id as NavId)}
      memberships={memberships}
      activeOrgId={activeOrgId}
      onSelectOrg={handleSelectOrg}
      userEmail={authUser.email ?? authUser.id}
      darkMode={darkMode}
      onToggleDarkMode={() => setDarkMode((d) => !d)}
      onSignOut={() => logOut()}
      primaryAction={
        <Button
          size="sm"
          variant="secondary"
          disabled={loadingTenant}
          onClick={() => (activeOrgId ? loadTenantBundle(activeOrgId) : loadAuthenticatedContext())}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loadingTenant ? 'animate-spin' : ''}`} />
          Refresh
        </Button>
      }
    >
      <div className="space-y-5">
        {isOffline && (
          <div
            role="status"
            aria-live="polite"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-700 dark:text-amber-300"
          >
            <span>You appear to be offline. Changes cannot be synced until connectivity is restored.</span>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => (activeOrgId ? loadTenantBundle(activeOrgId) : loadAuthenticatedContext())}
            >
              Retry connection
            </Button>
          </div>
        )}
        {errorState && (
          <ErrorBanner
            message={errorState.message}
            correlationId={errorState.correlationId}
            onDismiss={() => setErrorState(null)}
          />
        )}

        {loadingTenant && !activeMembership ? (
          <LoadingRows count={5} />
        ) : !activeMembership && errorState ? (
          <div className="rounded-xl border border-[var(--fc-border)] bg-[var(--fc-surface)] p-6 text-sm text-[var(--fc-muted)]">
            <div className="font-medium text-[var(--fc-text)]">
              Unable to load workspace context
            </div>
            <p className="mt-1">
              Resolve the database connection notice above and click retry to synchronize your workspace.
            </p>
            <div className="mt-4">
              <Button size="sm" variant="primary" onClick={() => loadAuthenticatedContext()}>
                <RefreshCw className="h-3.5 w-3.5" />
                Retry workspace sync
              </Button>
            </div>
          </div>
        ) : !activeMembership ? (
          <LoadingRows count={4} />
        ) : (
          <Suspense fallback={<LoadingRows count={5} />}>
            {activeNav === 'overview' ? (
              <OverviewView
                activeMembership={activeMembership}
                membersCount={members.length}
                apiKeysCount={apiKeys.filter((k) => !k.revokedAt).length}
                modules={modules}
                records={records}
                outbox={outbox}
                auditLogs={auditLogs}
                onCreateOrganization={handleCreateOrg}
                onNavigate={(s) => setActiveNav(s as NavId)}
              />
            ) : activeNav === 'organizations' ? (
              <OrganizationsView
                key={activeMembership.organizationId}
                activeMembership={activeMembership}
                members={members}
                roles={roles}
                onUpdateOrg={handleUpdateOrg}
                onInviteMember={handleInviteMember}
                onChangeMemberStatus={handleChangeMemberStatus}
                onChangeMemberRole={handleChangeMemberRole}
                onRemoveMember={handleRemoveMember}
              />
            ) : activeNav === 'access' ? (
              <AccessControlView
                roles={roles}
                permissions={permissions}
                onCreateRole={handleCreateRole}
                onUpdateRole={handleUpdateRole}
                onDeleteRole={handleDeleteRole}
                onRegisterPermission={handleRegisterPermission}
              />
            ) : activeNav === 'records' ? (
              <RecordsVariationView
                modules={modules}
                records={records}
                members={members}
                currentUserEmail={authUser.email ?? ''}
                onToggleModule={handleToggleModule}
                onCreateModule={handleCreateModule}
                onSaveModuleSchema={handleSaveModuleSchema}
                onCreateRecord={handleCreateRecord}
                onUpdateRecord={handleUpdateRecord}
                onUpdateRecordStatus={handleUpdateRecordStatus}
                onDeleteRecord={handleDeleteRecord}
              />
            ) : activeNav === 'outbox' ? (
              <OutboxIntegrationsView
                events={outbox}
                notifications={notifications}
                integrations={integrations}
                onDispatchOutbox={handleDispatchOutbox}
                onRetryEvent={handleRetryOutboxEvent}
                onSendNotification={handleSendNotification}
                onRegisterIntegration={handleRegisterIntegration}
                onTestIntegration={handleTestIntegration}
              />
            ) : activeNav === 'account' ? (
              <AccountSettingsView
                email={authUser.email ?? authUser.id}
                initialDisplayName={userDisplayName || authUser.email?.split('@')[0] || ''}
                recoveryNotice={recoveryNotice}
                onUpdateProfile={handleUpdateProfile}
                onUpdatePassword={handleUpdatePassword}
              />
            ) : (
              <AuditSecurityView
                auditLogs={auditLogs}
                permissions={permissions}
                apiKeys={apiKeys}
                apiKeysMigrationRequired={apiKeysMigrationRequired}
                securityResult={securityResult}
                onRunSecurityCheck={handleRunSecurityCheck}
                onExportData={handleExportData}
                onImportData={handleImportData}
                onCreateApiKey={handleCreateApiKey}
                onRevokeApiKey={handleRevokeApiKey}
              />
            )}
          </Suspense>
        )}
      </div>
    </AppShell>
  );
}

export default App;
