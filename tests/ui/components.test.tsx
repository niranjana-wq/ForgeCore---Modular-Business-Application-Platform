import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  Button,
  ErrorBanner,
  MetricStrip,
  NoticeBanner,
} from '../../src/packages/forgecore-ui/index.tsx';
import { LayoutDashboard } from 'lucide-react';
import { AppShell } from '../../src/packages/forgecore-app-shell/index.tsx';
import { NotificationsInboxModal } from '../../src/components/NotificationsInboxModal.tsx';
import { OrganizationsView } from '../../src/views/OrganizationsView.tsx';
import { RecordsVariationView } from '../../src/views/RecordsVariationView.tsx';
import { OfflineIndicator, PWAInstallButton } from '../../src/components/PWAStatusControls.tsx';
import { SyncDevicesView } from '../../src/views/SyncDevicesView.tsx';
import { AiCaptureReviewPanel } from '../../src/components/AiCaptureReviewPanel.tsx';
import { formatLocalizedDate, formatLocalizedNumber, t } from '../../src/lib/i18n.ts';

describe('ForgeCore UI Components & Localization', () => {
  it('renders accessible Button, ErrorBanner, and NoticeBanner', () => {
    render(
      <div>
        <Button variant="primary">Save Record</Button>
        <ErrorBanner message="Forbidden action" correlationId="corr-ui-1" />
        <NoticeBanner tone="warning" message="Email delivery failed: sandbox restriction" />
      </div>,
    );

    expect(screen.getByRole('button', { name: 'Save Record' })).toBeInTheDocument();
    expect(screen.getByText('Forbidden action')).toBeInTheDocument();
    expect(screen.getByText(/Ref corr-ui-/)).toBeInTheDocument();
    expect(screen.getByText('Email delivery failed: sandbox restriction')).toBeInTheDocument();
  });

  it('renders MetricStrip items', () => {
    render(
      <MetricStrip
        items={[
          { label: 'Active Tenants', value: 12, hint: 'Isolated via RLS' },
          { label: 'Outbox Pending', value: 0, hint: 'All delivered' },
        ]}
      />,
    );

    expect(screen.getByText('Active Tenants')).toBeInTheDocument();
    expect(screen.getByText('12')).toBeInTheDocument();
  });

  it('formats numbers and dates for English (en-US) and Tamil (ta-IN)', () => {
    expect(formatLocalizedNumber(12345, 'en-US')).toBe('12,345');
    expect(formatLocalizedNumber(12345, 'ta-IN')).toBeTruthy();
    expect(formatLocalizedDate('2026-12-12T00:00:00Z', 'en-US')).toContain('2026');
    expect(formatLocalizedDate('2026-12-12T00:00:00Z', 'ta-IN')).toBeTruthy();
  });

  it('renders NotificationsInboxModal with filters, failure diagnostics, and retry action', async () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    render(
      <NotificationsInboxModal
        open={true}
        canRetry={true}
        emailProvider={{
          configured: true,
          usingSandboxSender: true,
          fromAddress: 'ForgeCore <onboarding@resend.dev>',
        }}
        notifications={[
          {
            id: 101,
            organizationId: 1,
            channel: 'in-app',
            recipient: 'alice@acme.com',
            subject: 'Workspace Foundation Provisioned',
            body: 'Tenant initialized cleanly.',
            status: 'delivered',
            correlationId: 'corr-1',
            createdAt: '2026-12-14T08:00:00Z',
          },
          {
            id: 102,
            organizationId: 1,
            channel: 'email',
            recipient: 'bob@external.com',
            subject: 'Workspace invite: Acme',
            body: 'Resend sandbox restriction (HTTP 403)',
            status: 'failed',
            correlationId: 'corr-2',
            createdAt: '2026-12-14T08:05:00Z',
          },
        ]}
        onClose={() => undefined}
        onRetryNotification={onRetry}
        onOpenCompose={() => undefined}
      />,
    );

    expect(screen.getByText('Notifications Inbox')).toBeInTheDocument();
    expect(screen.getByText('Workspace Foundation Provisioned')).toBeInTheDocument();
    expect(screen.getByText('Resend sandbox restriction (HTTP 403)')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'In-App' }));
    expect(screen.getByText('Workspace Foundation Provisioned')).toBeInTheDocument();
    expect(screen.queryByText('Workspace invite: Acme')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Failed / Queued' }));
    expect(screen.getByText('Workspace invite: Acme')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(onRetry).toHaveBeenCalledWith(102));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled());
  });

  it('protects the sole active owner role select in OrganizationsView', () => {
    render(
      <OrganizationsView
        activeMembership={{
          membershipId: 1,
          status: 'active',
          organizationId: 1,
          organizationName: 'Acme Corp',
          organizationSlug: 'acme-corp',
          appProfile: 'core',
          settingsJson: {},
          roles: ['owner'],
          permissions: ['orgs.manage', 'members.manage'],
        }}
        members={[
          {
            id: 1,
            status: 'active',
            createdAt: '2026-12-14T08:00:00Z',
            userId: 1,
            uid: 'u1',
            email: 'owner@acme.com',
            displayName: 'Owner User',
            roles: [{ id: 10, key: 'owner', name: 'Organization Owner' }],
          },
        ]}
        roles={[
          { id: 10, organizationId: 1, key: 'owner', name: 'Organization Owner', description: '', permissions: [] },
          { id: 11, organizationId: 1, key: 'viewer', name: 'Viewer', description: '', permissions: [] },
        ]}
        onUpdateOrg={async () => undefined}
        onInviteMember={async () => true}
        onChangeMemberStatus={async () => undefined}
        onChangeMemberRole={async () => undefined}
        onRemoveMember={async () => undefined}
      />,
    );

    expect(screen.getByLabelText('Role for owner@acme.com')).toBeDisabled();
    expect(screen.getByText('Last active owner (protected)')).toBeInTheDocument();
  });

  it('exposes LeadFlow lost stage in RecordsVariationView pipeline board', () => {
    render(
      <RecordsVariationView
        modules={[
          {
            id: 1,
            organizationId: 1,
            moduleKey: 'variation.leadflow',
            enabled: true,
            configJson: {},
            updatedAt: '2026-12-15T00:00:00Z',
          },
        ]}
        records={[
          {
            id: 42,
            organizationId: 1,
            moduleKey: 'variation.leadflow',
            title: 'Lost HVAC Bid',
            status: 'lost',
            dataJson: { serviceType: 'HVAC Install' },
            createdByUid: 'u1',
            createdAt: '2026-12-15T00:00:00Z',
            updatedAt: '2026-12-15T00:00:00Z',
          },
        ]}
        members={[]}
        currentUserEmail="owner@acme.com"
        onToggleModule={async () => undefined}
        onCreateModule={async () => undefined}
        onDeleteModule={async () => undefined}
        onSaveModuleSchema={async () => undefined}
        onCreateRecord={async () => undefined}
        onUpdateRecord={async () => undefined}
        onUpdateRecordStatus={async () => undefined}
        onDeleteRecord={async () => undefined}
      />,
    );

    fireEvent.click(screen.getAllByRole('button', { name: 'Open Board' })[0]);
    expect(screen.getByText('new → qualified → estimate_sent → won → lost')).toBeInTheDocument();
    expect(screen.getByText('Lost HVAC Bid')).toBeInTheDocument();
    expect(screen.getAllByText('lost').length).toBeGreaterThanOrEqual(1);
  });

  it('wires i18n translations into AppShell for en-US and ta-IN locales', () => {
    expect(t('en-US', 'nav.overview')).toBe('Overview');
    expect(t('ta-IN', 'nav.overview')).toBe('மேலோட்டம்');
    render(
      <AppShell
        brandName="ForgeCore"
        sectionLabel={t('ta-IN', 'nav.overview')}
        navItems={[{ id: 'overview', label: t('ta-IN', 'nav.overview'), icon: LayoutDashboard }]}
        activeNavId="overview"
        onSelectNav={() => undefined}
        memberships={[]}
        activeOrgId={null}
        onSelectOrg={() => undefined}
        userEmail="owner@acme.com"
        darkMode={false}
        onToggleDarkMode={() => undefined}
        workspaceTenantLabel={t('ta-IN', 'shell.workspaceTenant')}
        onSignOut={() => undefined}
      >
        <div>Body</div>
      </AppShell>,
    );
    expect(screen.getByText('பணியிட நிறுவனம்')).toBeInTheDocument();
    expect(screen.getAllByText('மேலோட்டம்').length).toBeGreaterThanOrEqual(1);
  });

  it('renders OfflineIndicator, PWAInstallButton, and SyncDevicesView conflict/pairing controls', async () => {
    const onResolve = vi.fn().mockResolvedValue(undefined);
    const onSyncNow = vi.fn().mockResolvedValue(undefined);
    render(
      <div>
        <OfflineIndicator isOffline={false} queuedCount={2} conflictsCount={1} />
        <PWAInstallButton
          canInstall={true}
          isInstalled={false}
          needRefresh={false}
          onInstall={() => undefined}
          onApplyUpdate={() => undefined}
        />
        <SyncDevicesView
          isOffline={false}
          localDeviceId="dev-ui-1"
          lastSyncedAt="2026-12-16T00:00:00Z"
          queuedMutations={[
            {
              clientMutationId: 'mut-1',
              organizationId: 1,
              operation: 'create',
              moduleKey: 'variation.leadflow',
              title: 'Offline Field Lead',
              status: 'new',
              createdAt: '2026-12-16T00:00:00Z',
            },
          ]}
          conflicts={[
            {
              id: 77,
              organizationId: 1,
              recordId: 12,
              deviceId: 'dev-ui-1',
              baseVersion: 1,
              serverVersion: 2,
              clientPayloadJson: { operation: 'update', title: 'Local Title', status: 'qualified' },
              serverPayloadJson: { title: 'Server Title', status: 'qualified' },
              status: 'open',
              resolvedByUid: null,
              resolvedAt: null,
              createdAt: '2026-12-16T00:00:00Z',
            },
          ]}
          devices={[
            {
              id: 5,
              organizationId: 1,
              userId: 1,
              deviceId: 'dev-ui-1',
              deviceName: 'Field Pixel',
              platform: 'mobile',
              status: 'paired',
              pairingExpiresAt: null,
              capabilitiesJson: {},
              lastSeenAt: '2026-12-16T00:00:00Z',
              createdAt: '2026-12-16T00:00:00Z',
            },
          ]}
          onSyncNow={onSyncNow}
          onDiscardQueuedMutation={async () => undefined}
          onResolveConflict={onResolve}
          onCreatePairCode={async () => ({ pairingCode: 'ABCD-2345', expiresAt: '2026-12-16T01:00:00Z' })}
          onClaimPairCode={async () => true}
          onHeartbeatDevice={async () => undefined}
          onRevokeDevice={async () => undefined}
        />
      </div>,
    );

    expect(screen.getByRole('button', { name: 'Sync status: 1 Conflict' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Install ForgeCore App' })).toBeInTheDocument();
    expect(screen.getByText(/Offline Field Lead/)).toBeInTheDocument();
    expect(screen.getByText(/Local Title/)).toBeInTheDocument();
    expect(screen.getByText(/Server Title/)).toBeInTheDocument();
    expect(screen.getByText(/Field Pixel/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Sync Now' }));
    await waitFor(() => expect(onSyncNow).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: /Merge & Save/i }));
    await waitFor(() =>
      expect(onResolve).toHaveBeenCalledWith(77, { resolution: 'merge', mergedTitle: 'Local Title' }),
    );
  });

  it('renders AiCaptureReviewPanel and supports capture extraction plus review approve/reject', async () => {
    const onExtract = vi.fn().mockResolvedValue(true);
    const onApprove = vi.fn().mockResolvedValue(undefined);
    const onReject = vi.fn().mockResolvedValue(undefined);

    render(
      <AiCaptureReviewPanel
        catalog={[
          {
            moduleKey: 'variation.leadflow',
            appName: 'LeadFlow',
            recordNoun: 'Lead',
            domainSummary: 'Sales pipeline',
            statuses: ['new', 'qualified', 'estimate_sent', 'won', 'lost'],
            supportsPipelineBoard: true,
            sampleTitlePlaceholder: 'Lead title',
            fields: [],
          },
        ]}
        reviews={[
          {
            id: 91,
            organizationId: 1,
            sourceType: 'ocr_image',
            targetModuleKey: 'variation.leadflow',
            sourceFilename: 'work-order.png',
            sourceMimeType: 'image/png',
            rawTranscript: 'Northside Roof Repair estimate requested by Priya.',
            extractedTitle: 'Northside Roof Lead',
            extractedStatus: 'new',
            extractedDataJson: { company: 'Northside' },
            confidence: 0.94,
            modelUsed: 'gemini-4-hydrogen',
            status: 'pending_review',
            approvedRecordId: null,
            reviewedByUid: null,
            reviewedAt: null,
            reviewNote: null,
            correlationId: 'corr-ai-91',
            createdByUid: 'u1',
            createdAt: '2026-12-17T00:00:00Z',
          },
        ]}
        onClose={() => undefined}
        onExtractCapture={onExtract}
        onApproveReview={onApprove}
        onRejectReview={onReject}
      />,
    );

    expect(screen.getByText(/Multimodal AI Capture/i)).toBeInTheDocument();
    expect(screen.getByText(/Northside Roof Repair estimate requested/i)).toBeInTheDocument();
    expect(screen.getByDisplayValue('Northside Roof Lead')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Approve & Create Record/i }));
    await waitFor(() =>
      expect(onApprove).toHaveBeenCalledWith(91, { title: 'Northside Roof Lead', status: 'new' }),
    );

    fireEvent.change(screen.getByLabelText(/Capture Input Type/i), {
      target: { value: 'text_note' },
    });
    fireEvent.change(screen.getByLabelText(/Unstructured Field Note/i), {
      target: { value: 'Call Acme HVAC tomorrow at 9am.' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Extract to Review Queue/i }));
    await waitFor(() =>
      expect(onExtract).toHaveBeenCalledWith({
        sourceType: 'text_note',
        targetModuleKey: 'variation.leadflow',
        textInput: 'Call Acme HVAC tomorrow at 9am.',
      }),
    );
  });

  it('renders ArtCraft Creative Studio board stages in RecordsVariationView', () => {
    render(
      <RecordsVariationView
        modules={[
          {
            id: 2,
            organizationId: 1,
            moduleKey: 'variation.artcraft',
            enabled: true,
            configJson: { label: 'ArtCraft Creative Studio' },
            updatedAt: '2026-12-17T00:00:00Z',
          },
        ]}
        records={[
          {
            id: 501,
            organizationId: 1,
            moduleKey: 'variation.artcraft',
            title: 'Solstice Coffee Packaging Suite',
            status: 'client_review',
            dataJson: { medium: 'Print Packaging', dimensions: '1800x2400px 300dpi' },
            createdByUid: 'u1',
            createdAt: '2026-12-17T00:00:00Z',
            updatedAt: '2026-12-17T00:00:00Z',
          },
        ]}
        members={[]}
        currentUserEmail="owner@studio.dev"
        onToggleModule={async () => undefined}
        onCreateModule={async () => undefined}
        onDeleteModule={async () => undefined}
        onSaveModuleSchema={async () => undefined}
        onCreateRecord={async () => undefined}
        onUpdateRecord={async () => undefined}
        onUpdateRecordStatus={async () => undefined}
        onDeleteRecord={async () => undefined}
      />,
    );

    const artcraftHeading = screen.getByRole('heading', { name: 'ArtCraft Creative Studio' });
    const artcraftCard = artcraftHeading.closest('.rounded-xl') as HTMLElement;
    fireEvent.click(within(artcraftCard).getByRole('button', { name: 'Open Board' }));
    expect(
      screen.getByText('concept → sketch → in_production → client_review → approved → archived'),
    ).toBeInTheDocument();
    expect(screen.getByText('Solstice Coffee Packaging Suite')).toBeInTheDocument();
  });
});

