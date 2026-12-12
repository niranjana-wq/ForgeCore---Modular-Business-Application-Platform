import { z } from 'zod';

export const ModuleManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9._-]+$/),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  name: z.string().min(2).max(100),
  description: z.string().max(500).default(''),
  dependencies: z.array(z.string()).default([]),
  coreCompatibility: z.string().min(1),
  permissions: z.array(z.string()).default([]),
  migrations: z.array(z.string()).default([]),
  routes: z.array(z.string()).default([]),
  uiEntries: z.array(z.string()).default([]),
  platformSupport: z.array(z.enum(['web', 'desktop', 'android', 'api'])).min(1),
  license: z.string().min(1),
  isBuiltIn: z.boolean().default(false),
});

export type ModuleManifest = z.infer<typeof ModuleManifestSchema>;

export type ModuleLifecycleState = 'installed' | 'enabled' | 'disabled' | 'uninstalled';

export interface ModuleInstallationRecord {
  organizationId: number;
  moduleId: string;
  version: string;
  state: ModuleLifecycleState;
  dataPreserved: boolean;
  configJson: Record<string, unknown>;
  updatedAt: string;
}

export class ModuleLifecycleError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ModuleLifecycleError';
    this.code = code;
  }
}

export function validateModuleDependencies(
  manifest: ModuleManifest,
  installedModules: Map<string, ModuleInstallationRecord>,
): void {
  for (const depId of manifest.dependencies) {
    const dep = installedModules.get(depId);
    if (!dep || dep.state !== 'enabled') {
      throw new ModuleLifecycleError(
        'MISSING_MODULE_DEPENDENCY',
        `Module "${manifest.id}" requires enabled dependency "${depId}".`,
      );
    }
  }
}

export function checkCoreCompatibility(manifest: ModuleManifest, coreVersion: string): boolean {
  const [coreMajor] = coreVersion.split('.').map(Number);
  const match = manifest.coreCompatibility.match(/(\d+)\.x|\^(\d+)\.|>=(\d+)\./);
  if (!match) return true;
  const requiredMajor = Number(match[1] ?? match[2] ?? match[3]);
  return coreMajor === requiredMajor;
}

export class InMemoryModuleRegistry {
  private readonly manifests = new Map<string, ModuleManifest>();
  private readonly installations = new Map<string, ModuleInstallationRecord>();

  private key(orgId: number, moduleId: string): string {
    return `${orgId}:${moduleId}`;
  }

  registerManifest(manifest: ModuleManifest): ModuleManifest {
    const validated = ModuleManifestSchema.parse(manifest);
    this.manifests.set(validated.id, validated);
    return validated;
  }

  getManifest(moduleId: string): ModuleManifest | undefined {
    return this.manifests.get(moduleId);
  }

  listManifests(): ModuleManifest[] {
    return Array.from(this.manifests.values());
  }

  private getOrgInstallations(orgId: number): Map<string, ModuleInstallationRecord> {
    const map = new Map<string, ModuleInstallationRecord>();
    for (const [k, rec] of this.installations.entries()) {
      if (k.startsWith(`${orgId}:`)) {
        map.set(rec.moduleId, rec);
      }
    }
    return map;
  }

  install(orgId: number, moduleId: string, configJson: Record<string, unknown> = {}): ModuleInstallationRecord {
    const manifest = this.manifests.get(moduleId);
    if (!manifest) {
      throw new ModuleLifecycleError('MODULE_NOT_FOUND', `Unknown module "${moduleId}".`);
    }
    const rec: ModuleInstallationRecord = {
      organizationId: orgId,
      moduleId,
      version: manifest.version,
      state: 'installed',
      dataPreserved: true,
      configJson,
      updatedAt: new Date().toISOString(),
    };
    this.installations.set(this.key(orgId, moduleId), rec);
    return rec;
  }

  enable(orgId: number, moduleId: string): ModuleInstallationRecord {
    const manifest = this.manifests.get(moduleId);
    if (!manifest) {
      throw new ModuleLifecycleError('MODULE_NOT_FOUND', `Unknown module "${moduleId}".`);
    }
    const current = this.installations.get(this.key(orgId, moduleId)) ?? this.install(orgId, moduleId);
    validateModuleDependencies(manifest, this.getOrgInstallations(orgId));
    const next: ModuleInstallationRecord = {
      ...current,
      state: 'enabled',
      updatedAt: new Date().toISOString(),
    };
    this.installations.set(this.key(orgId, moduleId), next);
    return next;
  }

  /**
   * Disabling a module NEVER deletes business data (dataPreserved remains true).
   */
  disable(orgId: number, moduleId: string): ModuleInstallationRecord {
    const current = this.installations.get(this.key(orgId, moduleId));
    if (!current) {
      throw new ModuleLifecycleError('MODULE_NOT_INSTALLED', `Module "${moduleId}" is not installed.`);
    }
    const next: ModuleInstallationRecord = {
      ...current,
      state: 'disabled',
      dataPreserved: true,
      updatedAt: new Date().toISOString(),
    };
    this.installations.set(this.key(orgId, moduleId), next);
    return next;
  }

  upgrade(
    orgId: number,
    moduleId: string,
    targetVersion: string,
    options?: { destructiveMigration?: boolean; confirmDestructive?: boolean },
  ): ModuleInstallationRecord {
    const current = this.installations.get(this.key(orgId, moduleId));
    if (!current) {
      throw new ModuleLifecycleError('MODULE_NOT_INSTALLED', `Module "${moduleId}" is not installed.`);
    }
    if (options?.destructiveMigration && !options.confirmDestructive) {
      throw new ModuleLifecycleError(
        'CONFIRMATION_REQUIRED',
        'Destructive migration requires explicit confirmDestructive=true.',
      );
    }
    const next: ModuleInstallationRecord = {
      ...current,
      version: targetVersion,
      updatedAt: new Date().toISOString(),
    };
    this.installations.set(this.key(orgId, moduleId), next);
    return next;
  }

  uninstall(
    orgId: number,
    moduleId: string,
    options?: { confirmDestructive?: boolean },
  ): ModuleInstallationRecord {
    const current = this.installations.get(this.key(orgId, moduleId));
    if (!current) {
      throw new ModuleLifecycleError('MODULE_NOT_INSTALLED', `Module "${moduleId}" is not installed.`);
    }
    if (!options?.confirmDestructive) {
      throw new ModuleLifecycleError(
        'CONFIRMATION_REQUIRED',
        'Uninstalling a module requires explicit confirmDestructive=true.',
      );
    }
    const next: ModuleInstallationRecord = {
      ...current,
      state: 'uninstalled',
      dataPreserved: false,
      updatedAt: new Date().toISOString(),
    };
    this.installations.set(this.key(orgId, moduleId), next);
    return next;
  }
}
