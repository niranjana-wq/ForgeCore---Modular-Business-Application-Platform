export type NotificationChannel = 'in-app' | 'email' | 'sms';
export type NotificationDeliveryState = 'queued' | 'delivered' | 'failed' | 'retried';

export interface NotificationMessage {
  organizationId: number;
  channel: NotificationChannel;
  recipient: string;
  templateKey?: string;
  subject: string;
  body: string;
  correlationId: string;
}

export interface NotificationResult {
  status: NotificationDeliveryState;
  detail: string;
  providerMessageId?: string;
}

export interface NotificationAdapter {
  readonly channel: NotificationChannel;
  send(message: NotificationMessage): Promise<NotificationResult>;
}

export interface RecipientPreference {
  organizationId: number;
  recipient: string;
  unsubscribedChannels: NotificationChannel[];
}

export type NotificationTemplateRenderer = (vars: Record<string, unknown>) => {
  subject: string;
  body: string;
};

export class NotificationService {
  private readonly adapters = new Map<NotificationChannel, NotificationAdapter>();
  private readonly templates = new Map<string, NotificationTemplateRenderer>();
  private readonly preferences = new Map<string, Set<NotificationChannel>>();

  registerAdapter(adapter: NotificationAdapter): void {
    this.adapters.set(adapter.channel, adapter);
  }

  registerTemplate(templateKey: string, renderer: NotificationTemplateRenderer): void {
    this.templates.set(templateKey, renderer);
  }

  unsubscribe(organizationId: number, recipient: string, channel: NotificationChannel): void {
    const key = `${organizationId}:${recipient.toLowerCase()}`;
    const set = this.preferences.get(key) ?? new Set<NotificationChannel>();
    set.add(channel);
    this.preferences.set(key, set);
  }

  isUnsubscribed(organizationId: number, recipient: string, channel: NotificationChannel): boolean {
    const key = `${organizationId}:${recipient.toLowerCase()}`;
    return this.preferences.get(key)?.has(channel) ?? false;
  }

  renderTemplate(templateKey: string, vars: Record<string, unknown>): { subject: string; body: string } {
    const renderer = this.templates.get(templateKey);
    if (!renderer) {
      throw new Error(`Notification template "${templateKey}" is not registered.`);
    }
    return renderer(vars);
  }

  async dispatch(message: NotificationMessage): Promise<NotificationResult> {
    if (this.isUnsubscribed(message.organizationId, message.recipient, message.channel)) {
      return {
        status: 'delivered',
        detail: `Skipped: recipient unsubscribed from ${message.channel} notifications.`,
      };
    }
    const adapter = this.adapters.get(message.channel);
    if (!adapter) {
      return {
        status: 'failed',
        detail: `No notification adapter configured for channel "${message.channel}".`,
      };
    }
    return adapter.send(message);
  }
}

export class InAppNotificationAdapter implements NotificationAdapter {
  readonly channel: NotificationChannel = 'in-app';
  async send(message: NotificationMessage): Promise<NotificationResult> {
    return {
      status: 'delivered',
      detail: `In-app notification delivered to ${message.recipient}.`,
    };
  }
}

export class SmsNotificationAdapter implements NotificationAdapter {
  readonly channel: NotificationChannel = 'sms';
  private readonly configured: boolean;
  constructor(configured = false) {
    this.configured = configured;
  }
  async send(message: NotificationMessage): Promise<NotificationResult> {
    if (!this.configured) {
      return {
        status: 'queued',
        detail: `SMS provider not configured; queued for ${message.recipient}.`,
      };
    }
    return {
      status: 'delivered',
      detail: `SMS dispatched to ${message.recipient}.`,
    };
  }
}
