export interface PermissionSpec {
  key: string;
  scope: string;
  description: string;
}

export interface PolicyContext {
  organizationId: number;
  userId: number;
  roleKeys: string[];
  permissions: string[];
  resource?: {
    organizationId: number;
    ownerUserId?: number | null;
    status?: string;
    [key: string]: unknown;
  };
}

export type ResourcePolicy = (ctx: PolicyContext) => boolean;

export class AuthorizationError extends Error {
  readonly code = 'FORBIDDEN';
  readonly statusCode = 403;
  constructor(message: string) {
    super(message);
    this.name = 'AuthorizationError';
  }
}

export function hasPermission(grantedPermissions: readonly string[], requiredPermission: string): boolean {
  if (grantedPermissions.includes('*')) return true;
  return grantedPermissions.includes(requiredPermission);
}

export function assertPermission(grantedPermissions: readonly string[], requiredPermission: string): void {
  if (!hasPermission(grantedPermissions, requiredPermission)) {
    throw new AuthorizationError(`Missing required permission: ${requiredPermission}`);
  }
}

export class PermissionRegistry {
  private readonly permissions = new Map<string, PermissionSpec>();

  register(spec: PermissionSpec): void {
    this.permissions.set(spec.key, spec);
  }

  registerMany(specs: readonly PermissionSpec[]): void {
    for (const s of specs) this.register(s);
  }

  list(): PermissionSpec[] {
    return Array.from(this.permissions.values());
  }

  has(key: string): boolean {
    return this.permissions.has(key);
  }
}

export class PolicyEngine {
  private readonly policies = new Map<string, ResourcePolicy>();

  registerPolicy(action: string, policy: ResourcePolicy): void {
    this.policies.set(action, policy);
  }

  evaluate(action: string, ctx: PolicyContext): boolean {
    if (ctx.resource && ctx.resource.organizationId !== ctx.organizationId) {
      return false;
    }
    if (!hasPermission(ctx.permissions, action)) {
      return false;
    }
    const policy = this.policies.get(action);
    return policy ? policy(ctx) : true;
  }
}
