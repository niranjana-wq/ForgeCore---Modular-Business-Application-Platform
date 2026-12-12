import crypto from 'node:crypto';
import { z } from 'zod';

export const FORGECORE_API_VERSION = '1.0.0';
export const FORGECORE_CORE_VERSION = '1.0.0';

export const ApiErrorCodeSchema = z.enum([
  'VALIDATION_ERROR',
  'MISSING_ORGANIZATION_CONTEXT',
  'INVALID_REQUEST',
  'UNAUTHORIZED',
  'TOKEN_EXPIRED',
  'SESSION_REVOKED',
  'FORBIDDEN',
  'TENANT_ACCESS_DENIED',
  'MEMBERSHIP_INACTIVE',
  'NOT_FOUND',
  'ORGANIZATION_NOT_FOUND',
  'CONFLICT',
  'IDEMPOTENCY_CONFLICT',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
  'SERVICE_UNAVAILABLE',
  'SUPABASE_NOT_CONFIGURED',
  'SUPABASE_UNAVAILABLE',
]);

export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
    correlation_id: string;
    details?: unknown;
  };
}

export const PaginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  sortBy: z.string().min(1).max(64).default('created_at'),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
  search: z.string().max(200).optional(),
  status: z.string().max(64).optional(),
});

export type PaginationQuery = z.infer<typeof PaginationQuerySchema>;

export interface PaginatedResponse<T> {
  items: T[];
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
  correlation_id: string;
}

export function buildPaginatedResponse<T>(
  items: T[],
  total: number,
  query: Pick<PaginationQuery, 'page' | 'pageSize'>,
  correlationId: string,
): PaginatedResponse<T> {
  const totalPages = Math.max(1, Math.ceil(total / query.pageSize));
  return {
    items,
    pagination: {
      page: query.page,
      pageSize: query.pageSize,
      total,
      totalPages,
    },
    correlation_id: correlationId,
  };
}

export const EventEnvelopeSchema = z.object({
  eventId: z.string().uuid(),
  eventType: z.string().min(3).max(128),
  eventVersion: z.string().regex(/^\d+\.\d+$/).default('1.0'),
  occurredAt: z.string().datetime(),
  organizationId: z.number().int().positive().nullable(),
  actorUserId: z.number().int().nonnegative().nullable().optional(),
  correlationId: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
});

export type EventEnvelope<TPayload extends Record<string, unknown> = Record<string, unknown>> = {
  eventId: string;
  eventType: string;
  eventVersion: string;
  occurredAt: string;
  organizationId: number | null;
  actorUserId?: number | null;
  correlationId: string;
  payload: TPayload;
};

export function createEventEnvelope<TPayload extends Record<string, unknown>>(params: {
  eventType: string;
  eventVersion?: string;
  organizationId: number | null;
  actorUserId?: number | null;
  correlationId: string;
  payload: TPayload;
}): EventEnvelope<TPayload> {
  return {
    eventId: crypto.randomUUID(),
    eventType: params.eventType,
    eventVersion: params.eventVersion ?? '1.0',
    occurredAt: new Date().toISOString(),
    organizationId: params.organizationId,
    actorUserId: params.actorUserId ?? null,
    correlationId: params.correlationId,
    payload: params.payload,
  };
}
