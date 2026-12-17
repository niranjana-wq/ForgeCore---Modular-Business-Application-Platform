import { useCallback, useEffect, useMemo, useState } from 'react';
import type { User } from '@supabase/supabase-js';
import {
  Activity,
  Bell,
  Building2,
  KeyRound,
  Layers,
  LayoutDashboard,
  RefreshCw,
  ShieldCheck,
  Smartphone,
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
import {
  LOCALE_LABELS,
  t,
  type SupportedLocale,
  type UiTranslationKey,
} from './lib/i18n.ts';
import {
  getOrCreateLocalDeviceId,
  listOfflineMutations,
  loadTenantSnapshot,
  queueOfflineMutation,
  removeOfflineMutation,
  saveTenantSnapshot,
  type QueuedOfflineMutation,
} from './lib/offline-store.ts';
import { usePwaStatus } from './lib/pwa.ts';
import type { TenantQuotas, VariationFieldSpec } from './apps/variations/registry.ts';
import {
  forgeCoreClient,
  ForgeCoreApiError,
  type AiReviewItem,
  type AiSourceType,
  type AuditLogEntry,
  type BackgroundJobEntry,
  type EmailProviderInfo,
  type IntegrationEntry,
  type MembershipSummary,
  type NotificationEntry,
  type NotificationPreferenceEntry,
  type OrganizationMember,
  type OutboxEventEntry,
  type PairedDevice,
  type PermissionDefinition,
  type RoleDefinition,
  type SecurityCheckResult,
  type SyncConflict,
  type TenantApiKey,
  type TenantModule,
  type TenantRecord,
  type WorkerNodeEntry,
} from './packages/forgecore-api-client/index.ts';
import { Button, ErrorBanner, LoadingRows, NoticeBanner } from './packages/forgecore-ui/index.tsx';
import { AppShell, type ShellNavItem } from './packages/forgecore-app-shell/index.tsx';
import { NotificationsInboxModal } from './components/NotificationsInboxModal.tsx';
import { OfflineIndicator, PWAInstallButton } from './components/PWAStatusControls.tsx';
import { AuthLandingView } from './views/AuthLandingView.tsx';
import { OverviewView } from './views/OverviewView.tsx';
import { OrganizationsView } from './views/OrganizationsView.tsx';
import { AccessControlView } from './views/AccessControlView.tsx';
import { RecordsVariationView } from './views/RecordsVariationView.tsx';
import { OutboxIntegrationsView } from './views/OutboxIntegrationsView.tsx';
import { AuditSecurityView } from './views/AuditSecurityView.tsx';
import { AccountSettingsView } from './views/AccountSettingsView.tsx';
import { SyncDevicesView } from './views/SyncDevicesView.tsx';

type NavId = 'overview' | 'organizations' | 'access' | 'records' | 'sync' | 'outbox' | 'security' | 'account';

const NAV_BASE: { id: NavId; labelKey: UiTranslationKey; icon: ShellNavItem['icon'] }[] = [
  { id: 'overview', labelKey: 'nav.overview', icon: LayoutDashboard },
  { id: 'organizations', labelKey: 'nav.organizations', icon: Building2 },
  { id: 'access', labelKey: 'nav.access', icon: KeyRound },
  { id: 'records', labelKey: 'nav.records', icon: Layers },
  { id: 'sync', labelKey: 'nav.sync', icon: Smartphone },
  { id: 'outbox', labelKey: 'nav.outbox', icon: Activity },
  { id: 'security', labelKey: 'nav.security', icon: ShieldCheck },
  { id: 'account', labelKey: 'nav.account', icon: UserCog },
];

export function App() {
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [userDisplayName, setUserDisplayName] = useState('');
  const [authReady, setAuthReady] = useState(false);
  const [supabaseConfigured, setSupabaseConfigured] = useState(true);
  const [authBusy, setAuthBusy] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [recoveryNotice, setRecoveryNotice] = useState<string | null>(null);

  const [darkMode, setDarkMode] = useState<boolean>(() => {
    if (typeof window !== 'undefined' && window.matchMedia) {
      return window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
    return false;
  });

  const [locale, setLocale] = useState<SupportedLocale>(() => {
    if (typeof window !== 'undefined') {
      const saved = window.localStorage?.getItem('fc_locale');
      if (saved === 'en-US' || saved === 'ta-IN') return saved;
    }
    return 'en-US';
  });

  const navItems = useMemo<ShellNavItem[]>(
    () => NAV_BASE.map((item) => ({ id: item.id, label: t(locale, item.labelKey), icon: item.icon })),
    [locale],
  );

  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.localStorage?.setItem('fc_locale', locale);
    }
  }, [locale]);

  const [activeNav, setActiveNav] = useState<NavId>('overview');
  const [memberships, setMemberships] = useState<MembershipSummary[]>([]);
  const [activeOrgId, setActiveOrgId] = useState<number | null>(null);
  const [loadingTenant, setLoadingTenant] = useState(false);
  const [errorState, setErrorState] = useState<{ message: string; correlationId?: string } | null>(
    null,
  );
  const [noticeState, setNoticeState] = useState<{
    tone: 'warning' | 'success' | 'info';
    message: string;
  } | null>(null);
  const [inboxOpen, setInboxOpen] = useState(false);

  // Tenant-scoped platform state
  const [members, setMembers] = useState<OrganizationMember[]>([]);
  const [roles, setRoles] = useState<RoleDefinition[]>([]);
  const [permissions, setPermissions] = useState<PermissionDefinition[]>([]);
  const [modules, setModules] = useState<TenantModule[]>([]);
  const [records, setRecords] = useState<TenantRecord[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [outbox, setOutbox] = useState<OutboxEventEntry[]>([]);
  const [jobs, setJobs] = useState<BackgroundJobEntry[]>([]);
  const [jobsMigrationRequired, setJobsMigrationRequired] = useState(false);
  const [notifications, setNotifications] = useState<NotificationEntry[]>([]);
  const [emailProvider, setEmailProvider] = useState<EmailProviderInfo | null>(null);
  const [notificationPreferences, setNotificationPreferences] = useState<
    NotificationPreferenceEntry[]
  >([]);
  const [prefsMigrationRequired, setPrefsMigrationRequired] = useState(false);
  const [integrations, setIntegrations] = useState<IntegrationEntry[]>([]);
  const [apiKeys, setApiKeys] = useState<TenantApiKey[]>([]);
  const [apiKeysMigrationRequired, setApiKeysMigrationRequired] = useState(false);
  const [securityResult, setSecurityResult] = useState<SecurityCheckResult | null>(null);
  const [pairedDevices, setPairedDevices] = useState<PairedDevice[]>([]);
  const [syncConflicts, setSyncConflicts] = useState<SyncConflict[]>([]);
  const [syncMigrationRequired, setSyncMigrationRequired] = useState(false);
  const [queuedMutations, setQueuedMutations] = useState<QueuedOfflineMutation[]>([]);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [aiReviews, setAiReviews] = useState<AiReviewItem[]>([]);
  const [aiMigrationRequired, setAiMigrationRequired] = useState(false);
  const [workerNodes, setWorkerNodes] = useState<WorkerNodeEntry[]>([]);

  const pwa = usePwaStatus();
  const localDeviceId = useMemo(() => getOrCreateLocalDeviceId(), []);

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
          forgeCoreClient.getMemberships().catch(() => ({ memberships: [] })),
          forgeCoreClient.getRoles().catch(() => ({ roles: [], permissions: [] })),
          forgeCoreClient.getModules(),
          forgeCoreClient.getRecords(),
        ]);

        const [
          auditRes,
          outboxRes,
          jobsRes,
          notifRes,
          prefsRes,
          intRes,
          apiKeysRes,
          devicesRes,
          conflictsRes,
          aiReviewsRes,
          workersRes,
        ] = await Promise.all([
          forgeCoreClient.getAuditLogs().catch(() => ({ auditLogs: [] })),
          forgeCoreClient.getOutbox().catch(() => ({ events: [] })),
          forgeCoreClient.getJobs().catch(() => ({ jobs: [], migrationRequired: false })),
          forgeCoreClient.getNotifications().catch(() => ({ notifications: [], emailProvider: undefined })),
          forgeCoreClient
            .getNotificationPreferences()
            .catch(() => ({ preferences: [], migrationRequired: false })),
          forgeCoreClient.getIntegrations().catch(() => ({ integrations: [] })),
          forgeCoreClient.getApiKeys().catch(() => ({ apiKeys: [], migrationRequired: false })),
          forgeCoreClient.getDevices().catch(() => ({ devices: [], migrationRequired: false })),
          forgeCoreClient.getSyncConflicts('open').catch(() => ({ conflicts: [], migrationRequired: false })),
          forgeCoreClient.getAiReviews('all').catch(() => ({ reviewItems: [], migrationRequired: false })),
          forgeCoreClient.getWorkers().catch(() => ({ workers: { nodes: [] } })),
        ]);

        setMembers(membersRes.memberships);
        setRoles(rolesRes.roles);
        setPermissions(rolesRes.permissions);
        setModules(modulesRes.modules);
        setRecords(recordsRes.records);
        setAuditLogs(auditRes.auditLogs);
        setOutbox(outboxRes.events);
        setJobs(jobsRes.jobs);
        setJobsMigrationRequired(jobsRes.migrationRequired);
        setNotifications(notifRes.notifications);
        setEmailProvider(notifRes.emailProvider ?? null);
        setNotificationPreferences(prefsRes.preferences);
        setPrefsMigrationRequired(prefsRes.migrationRequired);
        setIntegrations(intRes.integrations);
        setApiKeys(apiKeysRes.apiKeys);
        setApiKeysMigrationRequired(apiKeysRes.migrationRequired);
        setPairedDevices(devicesRes.devices);
        setSyncConflicts(conflictsRes.conflicts);
        setSyncMigrationRequired(Boolean(devicesRes.migrationRequired || conflictsRes.migrationRequired));
        setAiReviews(aiReviewsRes.reviewItems);
        setAiMigrationRequired(Boolean(aiReviewsRes.migrationRequired));
        setWorkerNodes(workersRes.workers?.nodes ?? []);

        const syncedAt = new Date().toISOString();
        setLastSyncedAt(syncedAt);
        await saveTenantSnapshot({
          organizationId: orgId,
          records: recordsRes.records,
          modules: modulesRes.modules,
          lastSyncedAt: syncedAt,
        });
        const pending = await listOfflineMutations(orgId);
        setQueuedMutations(pending);
      } catch (err) {
        const snapshot = await loadTenantSnapshot(orgId);
        const pending = await listOfflineMutations(orgId);
        setQueuedMutations(pending);
        if (snapshot && (pwa.isOffline || err instanceof TypeError)) {
          setModules(snapshot.modules);
          setRecords(snapshot.records);
          setLastSyncedAt(snapshot.lastSyncedAt);
          setNoticeState({
            tone: 'info',
            message: 'Loaded cached tenant records from offline IndexedDB storage.',
          });
        } else {
          handleApiError(err);
        }
      } finally {
        setLoadingTenant(false);
      }
    },
    [handleApiError, pwa.isOffline],
  );

  const handleSyncNow = useCallback(async () => {
    if (!activeOrgId || pwa.isOffline) return;
    setErrorState(null);
    try {
      const pending = await listOfflineMutations(activeOrgId);
      if (pending.length > 0) {
        const pushRes = await forgeCoreClient.syncPush({
          deviceId: localDeviceId,
          mutations: pending.map((m) => ({
            clientMutationId: m.clientMutationId,
            operation: m.operation,
            recordId: m.recordId,
            moduleKey: m.moduleKey,
            title: m.title,
            status: m.status,
            dataJson: m.dataJson,
            expectedVersion: m.expectedVersion,
          })),
        });
        for (const item of pushRes.applied) {
          await removeOfflineMutation(item.clientMutationId);
        }
        for (const conflict of pushRes.conflicts) {
          const clientId = String(conflict.clientPayloadJson?.clientMutationId ?? '');
          if (clientId) await removeOfflineMutation(clientId);
        }
        if (pushRes.conflicts.length > 0) {
          setNoticeState({
            tone: 'warning',
            message: `${pushRes.conflicts.length} sync conflict(s) detected. Review and merge them in Sync & Devices.`,
          });
        } else if (pushRes.errors.length > 0) {
          setNoticeState({
            tone: 'warning',
            message: `${pushRes.errors.length} queued change(s) failed validation during sync.`,
          });
        } else if (pushRes.applied.length > 0) {
          setNoticeState({
            tone: 'success',
            message: `Synchronized ${pushRes.applied.length} offline mutation(s).`,
          });
        }
      }
      await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  }, [activeOrgId, handleApiError, loadTenantBundle, localDeviceId, pwa.isOffline]);

  useEffect(() => {
    if (!pwa.isOffline && activeOrgId && queuedMutations.length > 0) {
      void handleSyncNow();
    }
  }, [pwa.isOffline, activeOrgId, queuedMutations.length, handleSyncNow]);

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

  const handleCreateOrg = async (name: string, appProfile: string): Promise<boolean> => {
    setErrorState(null);
    setNoticeState(null);
    try {
      const res = await forgeCoreClient.createOrganization({ name, appProfile });
      await loadAuthenticatedContext(res.organization.id);
      setNoticeState({
        tone: 'success',
        message: `Organization "${res.organization.name}" created and active.`,
      });
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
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

  const handleInviteMember = async (
    email: string,
    displayName: string,
    roleId?: number,
  ): Promise<boolean> => {
    setErrorState(null);
    setNoticeState(null);
    try {
      const res = await forgeCoreClient.inviteMember({ email, displayName, roleId });
      if (activeOrgId) await loadTenantBundle(activeOrgId);
      if (res.emailDelivery?.status === 'failed') {
        setNoticeState({
          tone: 'warning',
          message: `Member "${email}" was added as invited, but email delivery failed: ${res.emailDelivery.detail}`,
        });
      } else if (res.emailDelivery?.status === 'queued') {
        setNoticeState({
          tone: 'info',
          message: `Member "${email}" was invited, and the invitation email was queued: ${res.emailDelivery.detail}`,
        });
      } else {
        setNoticeState({
          tone: 'success',
          message: `Invitation sent to ${email}.`,
        });
      }
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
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

  const handleDeleteModule = async (moduleKey: string) => {
    try {
      await forgeCoreClient.deleteModule(moduleKey);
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
    const queueOfflineCreate = async () => {
      if (!activeOrgId) return;
      const clientMutationId = `mut-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const tempId = -Date.now();
      await queueOfflineMutation({
        clientMutationId,
        organizationId: activeOrgId,
        operation: 'create',
        moduleKey: payload.moduleKey,
        title: payload.title,
        status: payload.status,
        dataJson: payload.dataJson,
        createdAt: new Date().toISOString(),
        localTempId: tempId,
      });
      const nowIso = new Date().toISOString();
      setRecords((prev) => [
        {
          id: tempId,
          organizationId: activeOrgId,
          moduleKey: payload.moduleKey,
          title: payload.title,
          status: payload.status,
          version: 1,
          dataJson: payload.dataJson,
          createdByUid: authUser?.id ?? 'offline',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        ...prev,
      ]);
      setQueuedMutations(await listOfflineMutations(activeOrgId));
      setNoticeState({
        tone: 'info',
        message: `Saved "${payload.title}" to offline IndexedDB queue. It will sync automatically when online.`,
      });
    };

    if (pwa.isOffline) {
      await queueOfflineCreate();
      return;
    }

    try {
      await forgeCoreClient.createRecord(payload);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      if (err instanceof TypeError) {
        await queueOfflineCreate();
      } else {
        handleApiError(err);
      }
    }
  };

  const handleUpdateRecord = async (
    id: number,
    payload: { title?: string; status?: string; dataJson?: Record<string, unknown> },
  ) => {
    const existingRec = records.find((r) => r.id === id);
    const expectedVersion = existingRec?.version;

    const queueOfflineUpdate = async () => {
      if (!activeOrgId) return;
      const clientMutationId = `mut-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await queueOfflineMutation({
        clientMutationId,
        organizationId: activeOrgId,
        operation: 'update',
        recordId: id,
        title: payload.title,
        status: payload.status,
        dataJson: payload.dataJson,
        expectedVersion,
        createdAt: new Date().toISOString(),
      });
      setRecords((prev) =>
        prev.map((r) =>
          r.id === id
            ? {
                ...r,
                title: payload.title ?? r.title,
                status: payload.status ?? r.status,
                dataJson: payload.dataJson ?? r.dataJson,
                updatedAt: new Date().toISOString(),
              }
            : r,
        ),
      );
      setQueuedMutations(await listOfflineMutations(activeOrgId));
      setNoticeState({
        tone: 'info',
        message: `Queued update for record #${id} offline.`,
      });
    };

    if (pwa.isOffline && id > 0) {
      await queueOfflineUpdate();
      return;
    }

    try {
      await forgeCoreClient.updateRecord(id, { ...payload, expectedVersion });
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      if (err instanceof TypeError && id > 0) {
        await queueOfflineUpdate();
      } else {
        handleApiError(err);
      }
    }
  };

  const handleUpdateRecordStatus = async (id: number, status: string) => {
    await handleUpdateRecord(id, { status });
  };

  const handleDeleteRecord = async (id: number) => {
    const existingRec = records.find((r) => r.id === id);
    const queueOfflineDelete = async () => {
      if (!activeOrgId) return;
      const clientMutationId = `mut-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await queueOfflineMutation({
        clientMutationId,
        organizationId: activeOrgId,
        operation: 'delete',
        recordId: id,
        expectedVersion: existingRec?.version,
        createdAt: new Date().toISOString(),
      });
      setRecords((prev) => prev.filter((r) => r.id !== id));
      setQueuedMutations(await listOfflineMutations(activeOrgId));
      setNoticeState({
        tone: 'info',
        message: `Queued deletion of record #${id} offline.`,
      });
    };

    if (pwa.isOffline && id > 0) {
      await queueOfflineDelete();
      return;
    }

    try {
      await forgeCoreClient.deleteRecord(id);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      if (err instanceof TypeError && id > 0) {
        await queueOfflineDelete();
      } else {
        handleApiError(err);
      }
    }
  };

  const handleDiscardQueuedMutation = async (clientMutationId: string) => {
    await removeOfflineMutation(clientMutationId);
    if (activeOrgId) {
      setQueuedMutations(await listOfflineMutations(activeOrgId));
    }
  };

  const handleResolveConflict = async (
    conflictId: number,
    payload: { resolution: 'local' | 'server' | 'merge'; mergedTitle?: string },
  ) => {
    try {
      await forgeCoreClient.resolveSyncConflict(conflictId, payload);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
      setNoticeState({ tone: 'success', message: `Conflict #${conflictId} resolved (${payload.resolution}).` });
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleCreatePairCode = async (payload: {
    platform: 'web' | 'mobile' | 'desktop';
    deviceName: string;
  }) => {
    try {
      const res = await forgeCoreClient.createDevicePairCode(payload);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
      return { pairingCode: res.pairingCode, expiresAt: res.expiresAt };
    } catch (err) {
      handleApiError(err);
      return null;
    }
  };

  const handleClaimPairCode = async (payload: {
    pairingCode: string;
    deviceId: string;
    platform: 'web' | 'mobile' | 'desktop';
    deviceName: string;
  }) => {
    try {
      await forgeCoreClient.claimDevicePairCode(payload);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
      setNoticeState({ tone: 'success', message: `Device "${payload.deviceName}" paired successfully.` });
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleHeartbeatDevice = async (deviceId: string) => {
    try {
      await forgeCoreClient.heartbeatDevice(deviceId);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleRevokeDevice = async (deviceId: string) => {
    try {
      await forgeCoreClient.revokeDevice(deviceId);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleExtractAiCapture = async (payload: {
    sourceType: AiSourceType;
    targetModuleKey: string;
    filename?: string;
    mimeType?: string;
    contentBase64?: string;
    textInput?: string;
  }) => {
    setErrorState(null);
    try {
      await forgeCoreClient.extractAiCapture(payload);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
      setNoticeState({
        tone: 'info',
        message: 'AI extraction complete and queued for human review.',
      });
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleApproveAiReview = async (
    reviewId: number,
    payload?: { title?: string; status?: string },
  ) => {
    setErrorState(null);
    try {
      const res = await forgeCoreClient.approveAiReview(reviewId, payload);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
      setNoticeState({
        tone: 'success',
        message: `Approved AI capture #${reviewId} into record #${res.record.id}.`,
      });
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleRejectAiReview = async (reviewId: number, reviewNote?: string) => {
    setErrorState(null);
    try {
      await forgeCoreClient.rejectAiReview(reviewId, { reviewNote });
      if (activeOrgId) await loadTenantBundle(activeOrgId);
      setNoticeState({
        tone: 'info',
        message: `AI capture #${reviewId} rejected.`,
      });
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

  const handleEnqueueJob = async (payload: {
    jobType: string;
    executionTarget?: 'any' | 'cloud' | 'local';
    targetDeviceId?: string;
    requiredCapabilities?: string[];
    runImmediately?: boolean;
  }) => {
    try {
      await forgeCoreClient.enqueueJob(payload);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    try {
      await forgeCoreClient.cancelJob(jobId);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleRetryJob = async (jobId: string) => {
    try {
      await forgeCoreClient.retryJob(jobId);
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
    setErrorState(null);
    setNoticeState(null);
    try {
      const res = await forgeCoreClient.sendNotification(payload);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
      const status = res.delivery?.status ?? res.notification.status;
      const detail = res.delivery?.detail ?? res.notification.body;
      if (status === 'failed') {
        setNoticeState({
          tone: 'warning',
          message: `Notification recorded, but delivery failed: ${detail}`,
        });
      } else if (status === 'queued') {
        setNoticeState({
          tone: 'info',
          message: `Notification queued for ${payload.recipient}: ${detail}`,
        });
      } else {
        setNoticeState({
          tone: 'success',
          message: `${payload.channel === 'email' ? 'Email' : 'In-app'} notification delivered to ${payload.recipient}.`,
        });
      }
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleRetryNotification = async (notificationId: number) => {
    setErrorState(null);
    setNoticeState(null);
    try {
      const res = await forgeCoreClient.retryNotification(notificationId);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
      const status = res.delivery?.status ?? res.notification.status;
      const detail = res.delivery?.detail ?? res.notification.body;
      if (status === 'failed') {
        setNoticeState({
          tone: 'warning',
          message: `Retry failed: ${detail}`,
        });
      } else if (status === 'queued') {
        setNoticeState({
          tone: 'info',
          message: `Notification remains queued: ${detail}`,
        });
      } else {
        setNoticeState({
          tone: 'success',
          message: `Notification #${notificationId} delivered on retry.`,
        });
      }
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleSetNotificationPreference = async (payload: {
    recipient: string;
    channel: 'in-app' | 'email';
    unsubscribed: boolean;
  }) => {
    try {
      await forgeCoreClient.setNotificationPreference(payload);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleRegisterIntegration = async (adapterKey: string, endpoint: string) => {
    try {
      const res = await forgeCoreClient.registerIntegration({ adapterKey, endpoint });
      if (activeOrgId) await loadTenantBundle(activeOrgId);
      return res;
    } catch (err) {
      handleApiError(err);
      return null;
    }
  };

  const handleRotateIntegrationSecret = async (integrationId: number) => {
    try {
      const res = await forgeCoreClient.rotateIntegrationSecret(integrationId);
      if (activeOrgId) await loadTenantBundle(activeOrgId);
      return res;
    } catch (err) {
      handleApiError(err);
      return null;
    }
  };

  const handleDeleteIntegration = async (integrationId: number) => {
    try {
      await forgeCoreClient.deleteIntegration(integrationId);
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
    );
  }

  const activeNavLabel = navItems.find((item) => item.id === activeNav)?.label ?? t(locale, 'nav.overview');

  return (
    <AppShell
      brandName="ForgeCore"
      sectionLabel={activeNavLabel}
      navItems={navItems}
      activeNavId={activeNav}
      onSelectNav={(id) => setActiveNav(id as NavId)}
      memberships={memberships}
      activeOrgId={activeOrgId}
      onSelectOrg={handleSelectOrg}
      userEmail={authUser.email ?? authUser.id}
      darkMode={darkMode}
      onToggleDarkMode={() => setDarkMode((d) => !d)}
      workspaceTenantLabel={t(locale, 'shell.workspaceTenant')}
      onSignOut={async () => {
        await forgeCoreClient.revokeCurrentSession().catch(() => undefined);
        await logOut();
      }}
      primaryAction={
        <div className="flex flex-wrap items-center justify-end gap-1.5 sm:gap-2">
          <OfflineIndicator
            isOffline={pwa.isOffline}
            queuedCount={queuedMutations.length}
            conflictsCount={syncConflicts.length}
            onClick={() => setActiveNav('sync')}
          />
          <PWAInstallButton
            canInstall={pwa.canInstall}
            isInstalled={pwa.isInstalled}
            needRefresh={pwa.needRefresh}
            onInstall={() => {
              void pwa.installApp();
            }}
            onApplyUpdate={pwa.applyUpdate}
          />
          <select
            aria-label={t(locale, 'shell.language')}
            value={locale}
            onChange={(e) => setLocale(e.target.value as SupportedLocale)}
            className="h-8 max-w-[96px] rounded-lg border border-[var(--fc-border)] bg-[var(--fc-surface)] px-2 text-xs font-medium text-[var(--fc-text)] outline-none sm:max-w-none"
          >
            {(Object.keys(LOCALE_LABELS) as SupportedLocale[]).map((code) => (
              <option key={code} value={code}>
                {LOCALE_LABELS[code]}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setInboxOpen(true)}
            aria-label="Open notifications inbox"
          >
            <Bell className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">{t(locale, 'shell.inbox')}</span>
            {notifications.length > 0 && (
              <span className="font-mono text-[11px] text-[var(--fc-muted)] tabular-nums">
                ({notifications.length})
              </span>
            )}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={loadingTenant}
            onClick={() => (activeOrgId ? loadTenantBundle(activeOrgId) : loadAuthenticatedContext())}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingTenant ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">{t(locale, 'shell.refresh')}</span>
          </Button>
        </div>
      }
    >
      <div className="space-y-5">
        {errorState && (
          <ErrorBanner
            message={errorState.message}
            correlationId={errorState.correlationId}
            onDismiss={() => setErrorState(null)}
          />
        )}

        {noticeState && (
          <NoticeBanner
            tone={noticeState.tone}
            message={noticeState.message}
            action={
              noticeState.tone === 'warning' ? (
                <Button size="sm" variant="secondary" onClick={() => setInboxOpen(true)}>
                  View Inbox
                </Button>
              ) : undefined
            }
            onDismiss={() => setNoticeState(null)}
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
        ) : activeNav === 'overview' ? (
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
            onDeleteModule={handleDeleteModule}
            onSaveModuleSchema={handleSaveModuleSchema}
            onCreateRecord={handleCreateRecord}
            onUpdateRecord={handleUpdateRecord}
            onUpdateRecordStatus={handleUpdateRecordStatus}
            onDeleteRecord={handleDeleteRecord}
            aiReviews={aiReviews}
            aiMigrationRequired={aiMigrationRequired}
            onExtractAiCapture={handleExtractAiCapture}
            onApproveAiReview={handleApproveAiReview}
            onRejectAiReview={handleRejectAiReview}
          />
        ) : activeNav === 'sync' ? (
          <SyncDevicesView
            isOffline={pwa.isOffline}
            localDeviceId={localDeviceId}
            lastSyncedAt={lastSyncedAt}
            queuedMutations={queuedMutations}
            conflicts={syncConflicts}
            devices={pairedDevices}
            migrationRequired={syncMigrationRequired}
            onSyncNow={handleSyncNow}
            onDiscardQueuedMutation={handleDiscardQueuedMutation}
            onResolveConflict={handleResolveConflict}
            onCreatePairCode={handleCreatePairCode}
            onClaimPairCode={handleClaimPairCode}
            onHeartbeatDevice={handleHeartbeatDevice}
            onRevokeDevice={handleRevokeDevice}
          />
        ) : activeNav === 'outbox' ? (
          <OutboxIntegrationsView
            events={outbox}
            jobs={jobs}
            jobsMigrationRequired={jobsMigrationRequired}
            workers={workerNodes}
            pairedDevices={pairedDevices}
            notifications={notifications}
            emailProvider={emailProvider}
            notificationPreferences={notificationPreferences}
            prefsMigrationRequired={prefsMigrationRequired}
            integrations={integrations}
            onDispatchOutbox={handleDispatchOutbox}
            onRetryEvent={handleRetryOutboxEvent}
            onEnqueueJob={handleEnqueueJob}
            onCancelJob={handleCancelJob}
            onRetryJob={handleRetryJob}
            onSendNotification={handleSendNotification}
            onRetryNotification={handleRetryNotification}
            onSetNotificationPreference={handleSetNotificationPreference}
            onRegisterIntegration={handleRegisterIntegration}
            onRotateIntegrationSecret={handleRotateIntegrationSecret}
            onDeleteIntegration={handleDeleteIntegration}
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
      </div>

      <NotificationsInboxModal
        open={inboxOpen}
        notifications={notifications}
        emailProvider={emailProvider}
        canRetry={Boolean(activeMembership?.permissions.includes('notifications.send'))}
        onClose={() => setInboxOpen(false)}
        onRetryNotification={handleRetryNotification}
        onOpenCompose={() => setActiveNav('outbox')}
      />
    </AppShell>
  );
}

export default App;
