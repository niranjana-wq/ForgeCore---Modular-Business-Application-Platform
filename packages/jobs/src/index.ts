import crypto from 'node:crypto';

export type JobStatus =
  | 'queued'
  | 'leased'
  | 'running'
  | 'completed'
  | 'failed'
  | 'dead_letter'
  | 'cancelled';

export interface BackgroundJob {
  id: string;
  organizationId: number;
  jobType: string;
  idempotencyKey: string;
  correlationId: string;
  payload: Record<string, unknown>;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  heartbeatAt: number | null;
  timeoutMs: number;
  scheduledAt: number;
  createdAt: number;
  completedAt: number | null;
  lastError: string | null;
}

export interface JobMetricsSnapshot {
  enqueued: number;
  completed: number;
  retried: number;
  failed: number;
  cancelled: number;
  totalDurationMs: number;
  totalQueueLatencyMs: number;
}

export type JobHandler = (job: BackgroundJob) => Promise<void>;

export class TenantJobQueue {
  private readonly jobs = new Map<string, BackgroundJob>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly handlers = new Map<string, JobHandler>();
  private readonly metrics: JobMetricsSnapshot = {
    enqueued: 0,
    completed: 0,
    retried: 0,
    failed: 0,
    cancelled: 0,
    totalDurationMs: 0,
    totalQueueLatencyMs: 0,
  };

  registerHandler(jobType: string, handler: JobHandler): void {
    this.handlers.set(jobType, handler);
  }

  enqueue(params: {
    organizationId: number;
    jobType: string;
    correlationId: string;
    payload: Record<string, unknown>;
    idempotencyKey?: string;
    maxAttempts?: number;
    timeoutMs?: number;
    delayMs?: number;
    now?: number;
  }): BackgroundJob {
    const now = params.now ?? Date.now();
    const idemp = params.idempotencyKey ?? crypto.randomUUID();
    const tenantKey = `${params.organizationId}:${params.jobType}:${idemp}`;
    const existingId = this.idempotencyIndex.get(tenantKey);
    if (existingId && this.jobs.has(existingId)) {
      return this.jobs.get(existingId)!;
    }

    const job: BackgroundJob = {
      id: crypto.randomUUID(),
      organizationId: params.organizationId,
      jobType: params.jobType,
      idempotencyKey: idemp,
      correlationId: params.correlationId,
      payload: params.payload,
      status: 'queued',
      attempts: 0,
      maxAttempts: params.maxAttempts ?? 3,
      leaseOwner: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
      timeoutMs: params.timeoutMs ?? 15_000,
      scheduledAt: now + (params.delayMs ?? 0),
      createdAt: now,
      completedAt: null,
      lastError: null,
    };

    this.jobs.set(job.id, job);
    this.idempotencyIndex.set(tenantKey, job.id);
    this.metrics.enqueued += 1;
    return job;
  }

  /**
   * Claims the next eligible job strictly for the specified organizationId.
   * Ensures one tenant can never consume another tenant's jobs.
   */
  claimNext(
    organizationId: number,
    workerId: string,
    leaseSeconds = 30,
    now = Date.now(),
  ): BackgroundJob | null {
    for (const job of this.jobs.values()) {
      if (job.organizationId !== organizationId) continue;
      const isRunnable =
        (job.status === 'queued' || job.status === 'failed') && job.scheduledAt <= now;
      const isExpiredLease =
        (job.status === 'leased' || job.status === 'running') &&
        job.leaseExpiresAt !== null &&
        job.leaseExpiresAt <= now;

      if (isRunnable || isExpiredLease) {
        job.status = 'leased';
        job.leaseOwner = workerId;
        job.leaseExpiresAt = now + leaseSeconds * 1000;
        job.heartbeatAt = now;
        job.attempts += 1;
        return job;
      }
    }
    return null;
  }

  heartbeat(jobId: string, organizationId: number, workerId: string, leaseSeconds = 30, now = Date.now()): boolean {
    const job = this.jobs.get(jobId);
    if (!job || job.organizationId !== organizationId || job.leaseOwner !== workerId) {
      return false;
    }
    job.heartbeatAt = now;
    job.leaseExpiresAt = now + leaseSeconds * 1000;
    return true;
  }

  cancel(jobId: string, organizationId: number): boolean {
    const job = this.jobs.get(jobId);
    if (!job || job.organizationId !== organizationId) return false;
    if (job.status === 'completed' || job.status === 'cancelled') return false;
    job.status = 'cancelled';
    job.leaseOwner = null;
    this.metrics.cancelled += 1;
    return true;
  }

  async processNext(organizationId: number, workerId: string, now = Date.now()): Promise<BackgroundJob | null> {
    const job = this.claimNext(organizationId, workerId, 30, now);
    if (!job) return null;

    const handler = this.handlers.get(job.jobType);
    if (!handler) {
      job.status = 'dead_letter';
      job.lastError = `No handler registered for job type "${job.jobType}".`;
      this.metrics.failed += 1;
      return job;
    }

    job.status = 'running';
    const queueLatency = Math.max(0, now - job.scheduledAt);
    this.metrics.totalQueueLatencyMs += queueLatency;
    const started = Date.now();

    try {
      await Promise.race([
        handler(job),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Job timed out after ${job.timeoutMs}ms`)), job.timeoutMs),
        ),
      ]);
      job.status = 'completed';
      job.completedAt = Date.now();
      job.leaseOwner = null;
      job.lastError = null;
      this.metrics.completed += 1;
      this.metrics.totalDurationMs += Date.now() - started;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Job execution failed';
      job.lastError = msg;
      job.leaseOwner = null;
      if (job.attempts >= job.maxAttempts) {
        job.status = 'dead_letter';
        this.metrics.failed += 1;
      } else {
        job.status = 'failed';
        const backoffMs = Math.min(30_000, 500 * 2 ** (job.attempts - 1));
        job.scheduledAt = Date.now() + backoffMs;
        this.metrics.retried += 1;
      }
      this.metrics.totalDurationMs += Date.now() - started;
    }
    return job;
  }

  listByOrganization(organizationId: number): BackgroundJob[] {
    return Array.from(this.jobs.values()).filter((j) => j.organizationId === organizationId);
  }

  getMetrics(): JobMetricsSnapshot {
    return { ...this.metrics };
  }
}
