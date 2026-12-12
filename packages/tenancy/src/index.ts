export type MembershipStatus = 'invited' | 'active' | 'suspended' | 'revoked';

export interface TenantContext {
  organizationId: number;
  organizationSlug: string;
  organizationName: string;
  userId: number;
  membershipId: number;
  membershipStatus: MembershipStatus;
  roleKeys: string[];
  permissions: string[];
  correlationId: string;
}

export class TenantIsolationError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'TenantIsolationError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function parseStrictOrganizationId(raw: string | string[] | undefined): number | null {
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val || !/^\d+$/.test(val.trim())) return null;
  const parsed = Number(val.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function assertActiveMembership(status: string): void {
  if (status !== 'active') {
    throw new TenantIsolationError(
      403,
      'MEMBERSHIP_INACTIVE',
      `Membership status is "${status}". Active membership is required.`,
    );
  }
}

/**
 * Ensures untrusted request body/query organizationId cannot override the
 * verified membership-backed TenantContext.
 */
export function assertNoUntrustedTenantOverride(
  verifiedOrgId: number,
  untrustedOrgId: unknown,
): void {
  if (untrustedOrgId === undefined || untrustedOrgId === null || untrustedOrgId === '') return;
  const numeric = Number(untrustedOrgId);
  if (!Number.isInteger(numeric) || numeric !== verifiedOrgId) {
    throw new TenantIsolationError(
      403,
      'TENANT_CONTEXT_OVERRIDE_FORBIDDEN',
      'Untrusted input cannot override the verified organization context.',
    );
  }
}

export function assertResourceOwnership(
  resourceOrganizationId: number,
  activeOrganizationId: number,
  resourceLabel = 'resource',
): void {
  if (resourceOrganizationId !== activeOrganizationId) {
    throw new TenantIsolationError(
      403,
      'TENANT_ACCESS_DENIED',
      `Cross-tenant access to ${resourceLabel} is forbidden.`,
    );
  }
}
