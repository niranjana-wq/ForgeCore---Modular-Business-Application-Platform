import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  Button,
  ErrorBanner,
  MetricStrip,
  NoticeBanner,
} from '../../src/packages/forgecore-ui/index.tsx';
import { NotificationsInboxModal } from '../../src/components/NotificationsInboxModal.tsx';
import { OrganizationsView } from '../../src/views/OrganizationsView.tsx';
import { formatLocalizedDate, formatLocalizedNumber } from '../../src/lib/i18n.ts';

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
});

