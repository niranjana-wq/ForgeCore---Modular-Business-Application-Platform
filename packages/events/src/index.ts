import { createEventEnvelope, type EventEnvelope } from '../../contracts/src/index.ts';

export type OutboxStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'dead_letter';

export interface OutboxRecord {
  id: number;
  eventId: string;
  organizationId: number;
  eventType: string;
  version: string;
  correlationId: string;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  createdAt: string;
  processedAt: string | null;
}

export type EventConsumer<TPayload extends Record<string, unknown> = Record<string, unknown>> = (
  event: EventEnvelope<TPayload>,
) => Promise<void>;

/**
 * At-least-once event dispatcher with idempotent consumer deduplication,
 * bounded exponential backoff, replay, and dead-letter handling.
 */
export class InMemoryOutboxDispatcher {
  private readonly events: OutboxRecord[] = [];
  private readonly processedEventKeys = new Set<string>();
  private readonly consumers = new Map<string, EventConsumer>();
  private seq = 1;

  registerConsumer(consumerName: string, handler: EventConsumer): void {
    this.consumers.set(consumerName, handler);
  }

  enqueue(params: {
    organizationId: number;
    eventType: string;
    correlationId: string;
    payload: Record<string, unknown>;
    version?: string;
    maxAttempts?: number;
  }): OutboxRecord {
    const envelope = createEventEnvelope({
      eventType: params.eventType,
      eventVersion: params.version ?? '1.0',
      organizationId: params.organizationId,
      correlationId: params.correlationId,
      payload: params.payload,
    });
    const record: OutboxRecord = {
      id: this.seq++,
      eventId: envelope.eventId,
      organizationId: params.organizationId,
      eventType: envelope.eventType,
      version: envelope.eventVersion,
      correlationId: envelope.correlationId,
      payload: envelope.payload,
      status: 'pending',
      attempts: 0,
      maxAttempts: params.maxAttempts ?? 3,
      nextAttemptAt: new Date().toISOString(),
      lastError: null,
      createdAt: envelope.occurredAt,
      processedAt: null,
    };
    this.events.push(record);
    return record;
  }

  /**
   * Idempotent delivery: if a duplicate eventId is delivered for the same consumer,
   * the consumer is invoked only once.
   */
  async deliverIdempotently(
    consumerName: string,
    envelope: EventEnvelope,
  ): Promise<{ delivered: boolean; duplicate: boolean }> {
    const handler = this.consumers.get(consumerName);
    if (!handler) {
      throw new Error(`No consumer registered for "${consumerName}".`);
    }
    const dedupeKey = `${consumerName}:${envelope.eventId}`;
    if (this.processedEventKeys.has(dedupeKey)) {
      return { delivered: false, duplicate: true };
    }
    await handler(envelope);
    this.processedEventKeys.add(dedupeKey);
    return { delivered: true, duplicate: false };
  }

  async dispatchPending(
    organizationId: number,
    consumerName: string,
    now = Date.now(),
  ): Promise<{ completed: number; retried: number; deadLettered: number }> {
    let completed = 0;
    let retried = 0;
    let deadLettered = 0;

    for (const rec of this.events) {
      if (rec.organizationId !== organizationId) continue;
      if (rec.status !== 'pending' && rec.status !== 'failed') continue;
      if (Date.parse(rec.nextAttemptAt) > now) continue;

      rec.status = 'processing';
      rec.attempts += 1;

      try {
        await this.deliverIdempotently(consumerName, {
          eventId: rec.eventId,
          eventType: rec.eventType,
          eventVersion: rec.version,
          occurredAt: rec.createdAt,
          organizationId: rec.organizationId,
          correlationId: rec.correlationId,
          payload: rec.payload,
        });
        rec.status = 'completed';
        rec.processedAt = new Date(now).toISOString();
        rec.lastError = null;
        completed += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Outbox delivery failed';
        rec.lastError = msg;
        if (rec.attempts >= rec.maxAttempts) {
          rec.status = 'dead_letter';
          deadLettered += 1;
        } else {
          rec.status = 'failed';
          const backoffMs = Math.min(60_000, 1000 * 2 ** (rec.attempts - 1));
          rec.nextAttemptAt = new Date(now + backoffMs).toISOString();
          retried += 1;
        }
      }
    }

    return { completed, retried, deadLettered };
  }

  replayDeadLetter(organizationId: number, eventId: string): OutboxRecord | null {
    const rec = this.events.find(
      (e) => e.organizationId === organizationId && e.eventId === eventId && e.status === 'dead_letter',
    );
    if (!rec) return null;
    rec.status = 'pending';
    rec.attempts = 0;
    rec.nextAttemptAt = new Date().toISOString();
    rec.lastError = null;
    return rec;
  }

  listByOrganization(organizationId: number): OutboxRecord[] {
    return this.events.filter((e) => e.organizationId === organizationId);
  }
}
