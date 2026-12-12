import { createEventEnvelope, type EventEnvelope } from '../../../packages/contracts/src/index.ts';
import type { PermissionSpec } from '../../../packages/authorization/src/index.ts';
import type { ModuleManifest } from '../../../packages/module-sdk/src/index.ts';

export const HRFLOW_MANIFEST: ModuleManifest = {
  id: 'variation.hrflow',
  version: '1.0.0',
  name: 'HRFlow Workforce & Leave Operations',
  description: 'Independent HR employee directory, attendance, and leave approval application built on ForgeCore.',
  dependencies: [],
  coreCompatibility: '>=1.0.0 <2.0.0',
  permissions: ['employees.read', 'employees.write', 'leave.request', 'leave.approve', 'attendance.record'],
  migrations: ['001_forgecore_schema.sql'],
  routes: ['/api/v1/tenants/records?moduleKey=variation.hrflow'],
  uiEntries: ['RecordsVariationView'],
  platformSupport: ['web', 'api'],
  license: 'MIT',
  isBuiltIn: true,
};

export const HRFLOW_PERMISSIONS: PermissionSpec[] = [
  { key: 'employees.read', scope: 'hrflow', description: 'Read employee profiles and departments' },
  { key: 'employees.write', scope: 'hrflow', description: 'Create and update employee profiles' },
  { key: 'leave.request', scope: 'hrflow', description: 'Submit leave requests' },
  { key: 'leave.approve', scope: 'hrflow', description: 'Approve or reject employee leave requests' },
  { key: 'attendance.record', scope: 'hrflow', description: 'Record daily employee attendance' },
];

export type LeaveRequestStatus = 'submitted' | 'manager_review' | 'approved' | 'rejected' | 'completed';

const ALLOWED_LEAVE_TRANSITIONS: Record<LeaveRequestStatus, LeaveRequestStatus[]> = {
  submitted: ['manager_review', 'rejected'],
  manager_review: ['approved', 'rejected'],
  approved: ['completed'],
  rejected: [],
  completed: [],
};

export interface LeaveRequestRecord {
  id: string;
  organizationId: number;
  employeeName: string;
  department: string;
  requestType: string;
  effectiveDate: string;
  status: LeaveRequestStatus;
}

export function canTransitionLeaveStatus(from: LeaveRequestStatus, to: LeaveRequestStatus): boolean {
  return ALLOWED_LEAVE_TRANSITIONS[from].includes(to);
}

export function transitionLeaveStatus(
  req: LeaveRequestRecord,
  nextStatus: LeaveRequestStatus,
): LeaveRequestRecord {
  if (!canTransitionLeaveStatus(req.status, nextStatus)) {
    throw new Error(`Invalid HRFlow leave transition from "${req.status}" to "${nextStatus}".`);
  }
  return { ...req, status: nextStatus };
}

export function createLeaveApprovedEvent(params: {
  organizationId: number;
  actorUserId: number;
  correlationId: string;
  leaveRequestId: string;
  employeeName: string;
}): EventEnvelope {
  return createEventEnvelope({
    eventType: 'hrflow.leave.approved',
    organizationId: params.organizationId,
    actorUserId: params.actorUserId,
    correlationId: params.correlationId,
    payload: {
      leaveRequestId: params.leaveRequestId,
      employeeName: params.employeeName,
    },
  });
}

export function renderLeaveApprovalNotification(vars: {
  employeeName: string;
  requestType: string;
  effectiveDate: string;
}) {
  return {
    subject: `Leave Approved: ${vars.employeeName}`,
    body: `${vars.employeeName}'s ${vars.requestType} starting ${vars.effectiveDate} has been approved.`,
  };
}
