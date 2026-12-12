import '@testing-library/jest-dom/vitest';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Button, ErrorBanner, MetricStrip } from '../../src/packages/forgecore-ui/index.tsx';
import { formatLocalizedDate, formatLocalizedNumber } from '../../src/lib/i18n.ts';

describe('ForgeCore UI Components & Localization', () => {
  it('renders accessible Button and ErrorBanner', () => {
    render(
      <div>
        <Button variant="primary">Save Record</Button>
        <ErrorBanner message="Forbidden action" correlationId="corr-ui-1" />
      </div>,
    );

    expect(screen.getByRole('button', { name: 'Save Record' })).toBeInTheDocument();
    expect(screen.getByText('Forbidden action')).toBeInTheDocument();
    expect(screen.getByText(/Ref corr-ui-/)).toBeInTheDocument();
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
});
