import type { getSupabaseAdmin } from '../lib/supabase-admin.ts';
import { mergeVariationCatalog } from '../apps/variations/registry.ts';
import { canTransitionLeadStage, type LeadStage } from '../../apps/leadflow/src/index.ts';
import { canTransitionLeaveStatus, type LeaveRequestStatus } from '../../apps/hrflow/src/index.ts';
import { canTransitionArtCraftStage, type ArtCraftStage } from '../../apps/artcraft/src/index.ts';

export interface ValidationFailure {
  status: number;
  code: string;
  message: string;
}

export async function getModuleAllowedStatuses(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  orgId: number,
  moduleKey: string,
): Promise<{ statuses: string[]; hasCustomStages: boolean } | null> {
  const { data: modRows } = await supabase
    .from('tenant_modules')
    .select('module_key, config_json')
    .eq('organization_id', orgId);

  const modules = (modRows ?? []).map((m) => ({
    moduleKey: String(m.module_key),
    configJson: (m.config_json ?? {}) as Record<string, unknown>,
  }));
  const catalog = mergeVariationCatalog(modules);
  const spec = catalog.find((v) => v.moduleKey === moduleKey);
  if (!spec) return null;

  const modRow = modules.find((m) => m.moduleKey === moduleKey);
  const customDesc =
    modRow?.configJson?.customDescriptor && typeof modRow.configJson.customDescriptor === 'object'
      ? (modRow.configJson.customDescriptor as Record<string, unknown>)
      : null;
  const hasCustomStages = Array.isArray(customDesc?.statuses) && customDesc.statuses.length >= 2;
  return { statuses: spec.statuses, hasCustomStages };
}

export async function validateRecordCreateRules(params: {
  supabase: ReturnType<typeof getSupabaseAdmin>;
  orgId: number;
  permissions: string[];
  moduleKey: string;
  title: string;
  status: string;
  dataJson: Record<string, unknown>;
}): Promise<ValidationFailure | null> {
  const { permissions: perms, moduleKey, title, status, dataJson } = params;
  if (!title.trim()) {
    return { status: 400, code: 'VALIDATION_ERROR', message: 'Record title is required.' };
  }

  const requestedAssignee =
    typeof dataJson.assigneeEmail === 'string' ? String(dataJson.assigneeEmail).trim() : '';

  if (moduleKey === 'variation.leadflow') {
    if (!perms.includes('leads.create')) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "leads.create".' };
    }
    if (requestedAssignee && !perms.includes('leads.assign')) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "leads.assign".' };
    }
    if (status === 'estimate_sent' && !perms.includes('leads.estimate')) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "leads.estimate".' };
    }
    if ((status === 'won' || status === 'lost') && !perms.includes('leads.close')) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "leads.close".' };
    }
  }

  if (moduleKey === 'variation.hrflow') {
    const isAttendance = dataJson.recordKind === 'attendance' || dataJson.requestType === 'Attendance';
    const isEmployee = dataJson.recordKind === 'employee';
    if (isAttendance && !perms.includes('attendance.record')) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "attendance.record".' };
    }
    if (isEmployee && !perms.includes('employees.write')) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "employees.write".' };
    }
    if (!isAttendance && !isEmployee && !perms.includes('leave.request') && !perms.includes('employees.write')) {
      return {
        status: 403,
        code: 'FORBIDDEN',
        message: 'Missing required permission "leave.request" or "employees.write".',
      };
    }
    if ((status === 'approved' || status === 'rejected') && !perms.includes('leave.approve')) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "leave.approve".' };
    }
  }

  if (moduleKey === 'variation.artcraft') {
    if (!perms.includes('artcraft.create')) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "artcraft.create".' };
    }
    if (status === 'client_review' && !perms.includes('artcraft.review')) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "artcraft.review".' };
    }
    if ((status === 'approved' || status === 'archived') && !perms.includes('artcraft.publish')) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "artcraft.publish".' };
    }
  }

  const moduleSpec = await getModuleAllowedStatuses(params.supabase, params.orgId, moduleKey);
  if (moduleSpec && !moduleSpec.statuses.includes(status)) {
    return {
      status: 400,
      code: 'VALIDATION_ERROR',
      message: `Invalid status "${status}" for module "${moduleKey}". Allowed: ${moduleSpec.statuses.join(', ')}.`,
    };
  }

  return null;
}

export async function validateRecordUpdateRules(params: {
  supabase: ReturnType<typeof getSupabaseAdmin>;
  orgId: number;
  permissions: string[];
  previous: {
    module_key: string;
    status: string;
    data_json: Record<string, unknown>;
  };
  nextStatus?: string;
  nextDataJson: Record<string, unknown>;
}): Promise<ValidationFailure | null> {
  const { permissions: perms, previous, nextStatus, nextDataJson } = params;
  const moduleKey = String(previous.module_key);
  const prevData = (previous.data_json ?? {}) as Record<string, unknown>;
  const prevAssignee =
    typeof prevData.assigneeEmail === 'string' ? prevData.assigneeEmail.trim().toLowerCase() : '';
  const nextAssignee =
    typeof nextDataJson.assigneeEmail === 'string' ? nextDataJson.assigneeEmail.trim().toLowerCase() : '';

  if (moduleKey === 'variation.leadflow') {
    if (nextAssignee !== prevAssignee && !perms.includes('leads.assign')) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "leads.assign".' };
    }
    if (nextStatus === 'estimate_sent' && nextStatus !== previous.status && !perms.includes('leads.estimate')) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "leads.estimate".' };
    }
    if ((nextStatus === 'won' || nextStatus === 'lost') && nextStatus !== previous.status && !perms.includes('leads.close')) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "leads.close".' };
    }
    if (
      !perms.includes('leads.create') &&
      !perms.includes('leads.assign') &&
      !perms.includes('leads.estimate') &&
      !perms.includes('leads.close')
    ) {
      return {
        status: 403,
        code: 'FORBIDDEN',
        message:
          'Missing LeadFlow write permission ("leads.create", "leads.assign", "leads.estimate", or "leads.close").',
      };
    }
  }

  if (moduleKey === 'variation.hrflow') {
    if (
      nextStatus &&
      (nextStatus === 'approved' || nextStatus === 'rejected') &&
      nextStatus !== previous.status &&
      !perms.includes('leave.approve')
    ) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "leave.approve".' };
    }
    const isAttendance = nextDataJson.recordKind === 'attendance' || nextDataJson.requestType === 'Attendance';
    const isEmployee = nextDataJson.recordKind === 'employee';
    if (isAttendance && !perms.includes('attendance.record')) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "attendance.record".' };
    }
    if (isEmployee && !perms.includes('employees.write')) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "employees.write".' };
    }
    if (
      !isAttendance &&
      !isEmployee &&
      !perms.includes('leave.request') &&
      !perms.includes('employees.write') &&
      !perms.includes('leave.approve')
    ) {
      return {
        status: 403,
        code: 'FORBIDDEN',
        message: 'Missing HRFlow write permission ("leave.request", "employees.write", or "leave.approve").',
      };
    }
  }

  if (moduleKey === 'variation.artcraft') {
    if (
      nextStatus &&
      nextStatus === 'client_review' &&
      nextStatus !== previous.status &&
      !perms.includes('artcraft.review')
    ) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "artcraft.review".' };
    }
    if (
      nextStatus &&
      (nextStatus === 'approved' || nextStatus === 'archived') &&
      nextStatus !== previous.status &&
      !perms.includes('artcraft.publish')
    ) {
      return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "artcraft.publish".' };
    }
    if (
      !perms.includes('artcraft.create') &&
      !perms.includes('artcraft.review') &&
      !perms.includes('artcraft.publish')
    ) {
      return {
        status: 403,
        code: 'FORBIDDEN',
        message: 'Missing ArtCraft write permission ("artcraft.create", "artcraft.review", or "artcraft.publish").',
      };
    }
  }

  if (nextStatus) {
    const moduleSpec = await getModuleAllowedStatuses(params.supabase, params.orgId, moduleKey);
    if (moduleSpec && !moduleSpec.statuses.includes(nextStatus)) {
      return {
        status: 400,
        code: 'VALIDATION_ERROR',
        message: `Invalid status "${nextStatus}" for module "${moduleKey}". Allowed: ${moduleSpec.statuses.join(', ')}.`,
      };
    }
    if (nextStatus !== previous.status && !moduleSpec?.hasCustomStages) {
      if (
        moduleKey === 'variation.leadflow' &&
        !canTransitionLeadStage(previous.status as LeadStage, nextStatus as LeadStage)
      ) {
        return {
          status: 422,
          code: 'INVALID_TRANSITION',
          message: `Invalid LeadFlow stage transition from "${previous.status}" to "${nextStatus}".`,
        };
      }
      if (
        moduleKey === 'variation.hrflow' &&
        !canTransitionLeaveStatus(previous.status as LeaveRequestStatus, nextStatus as LeaveRequestStatus)
      ) {
        return {
          status: 422,
          code: 'INVALID_TRANSITION',
          message: `Invalid HRFlow leave transition from "${previous.status}" to "${nextStatus}".`,
        };
      }
      if (
        moduleKey === 'variation.artcraft' &&
        !canTransitionArtCraftStage(previous.status as ArtCraftStage, nextStatus as ArtCraftStage)
      ) {
        return {
          status: 422,
          code: 'INVALID_TRANSITION',
          message: `Invalid ArtCraft stage transition from "${previous.status}" to "${nextStatus}".`,
        };
      }
    }
  }

  return null;
}

export function validateRecordDeleteRules(permissions: string[], moduleKey: string): ValidationFailure | null {
  if (moduleKey === 'variation.leadflow' && !permissions.includes('leads.close')) {
    return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "leads.close".' };
  }
  if (
    moduleKey === 'variation.hrflow' &&
    !permissions.includes('employees.write') &&
    !permissions.includes('leave.approve')
  ) {
    return {
      status: 403,
      code: 'FORBIDDEN',
      message: 'Missing required permission "employees.write" or "leave.approve".',
    };
  }
  if (moduleKey === 'variation.artcraft' && !permissions.includes('artcraft.publish')) {
    return { status: 403, code: 'FORBIDDEN', message: 'Missing required permission "artcraft.publish".' };
  }
  return null;
}
