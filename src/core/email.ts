import nodemailer from 'nodemailer';

export interface EmailDeliveryResult {
  status: 'delivered' | 'queued' | 'failed';
  detail: string;
}

export interface EmailProviderStatus {
  provider: 'smtp' | 'resend' | 'none';
  configured: boolean;
  usingSandboxSender: boolean;
  fromAddress: string;
  ignoredPublicFromDomain: string | null;
}

export interface SmtpTransportLike {
  sendMail(mail: {
    from: string;
    to: string;
    subject: string;
    text: string;
  }): Promise<{ messageId?: string; accepted?: string[]; response?: string }>;
}

type SmtpFactory = (config: ResolvedSmtpConfig) => SmtpTransportLike;

export interface ResolvedSmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
}

const DEFAULT_SANDBOX_FROM = 'ForgeCore <onboarding@resend.dev>';

const PUBLIC_WEBMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.co.in',
  'yahoo.co.uk',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'proton.me',
  'protonmail.com',
  'aol.com',
]);

let smtpFactoryOverride: SmtpFactory | null = null;

export function _setSmtpTransporterFactoryForTest(factory: SmtpFactory | null): void {
  smtpFactoryOverride = factory;
}

function stripOuterQuotes(value: string | undefined): string {
  return (value || '').trim().replace(/^["']|["']$/g, '').trim();
}

export function extractEmailAddress(raw: string): string {
  const angleMatch = raw.match(/<([^>]+)>/);
  return (angleMatch ? angleMatch[1] : raw).trim().toLowerCase();
}

export function extractEmailDomain(raw: string): string {
  const email = extractEmailAddress(raw);
  const atIdx = email.lastIndexOf('@');
  if (atIdx < 0) return '';
  return email.slice(atIdx + 1).trim().toLowerCase();
}

function resolveSmtpConfig(): ResolvedSmtpConfig | null {
  const user = stripOuterQuotes(process.env.SMTP_USER) || stripOuterQuotes(process.env.GMAIL_USER);
  const rawSmtpPass = stripOuterQuotes(process.env.SMTP_PASS);
  const rawGmailPass = stripOuterQuotes(process.env.GMAIL_APP_PASSWORD).replace(/\s+/g, '');
  const pass = rawSmtpPass || rawGmailPass;

  if (!user || !pass) return null;

  const explicitHost = stripOuterQuotes(process.env.SMTP_HOST);
  const userDomain = extractEmailDomain(user);
  const isGmailUser = userDomain === 'gmail.com' || userDomain === 'googlemail.com';

  const host = explicitHost || (isGmailUser ? 'smtp.gmail.com' : '');
  if (!host) return null;

  const rawPort = stripOuterQuotes(process.env.SMTP_PORT);
  const defaultPort = host === 'smtp.gmail.com' ? 465 : 587;
  const parsedPort = rawPort ? Number(rawPort) : defaultPort;
  const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : defaultPort;

  const rawSecure = stripOuterQuotes(process.env.SMTP_SECURE).toLowerCase();
  const secure = rawSecure === 'true' ? true : rawSecure === 'false' ? false : port === 465;

  return { host, port, secure, user, pass };
}

export function isEmailProviderConfigured(): boolean {
  return getEmailProviderStatus().configured;
}

export function getEmailProviderStatus(): EmailProviderStatus {
  const rawFrom = stripOuterQuotes(process.env.EMAIL_FROM) || DEFAULT_SANDBOX_FROM;
  const smtp = resolveSmtpConfig();

  if (smtp) {
    const isDefaultSandbox = /@resend\.dev\b/i.test(rawFrom);
    const smtpFrom = !isDefaultSandbox && extractEmailAddress(rawFrom).includes('@')
      ? rawFrom
      : `ForgeCore <${smtp.user}>`;
    return {
      provider: 'smtp',
      configured: true,
      usingSandboxSender: false,
      fromAddress: smtpFrom,
      ignoredPublicFromDomain: null,
    };
  }

  const resendApiKey = stripOuterQuotes(process.env.RESEND_API_KEY);
  const rawFromDomain = extractEmailDomain(rawFrom);
  const isPublicWebmail = Boolean(rawFromDomain && PUBLIC_WEBMAIL_DOMAINS.has(rawFromDomain));

  const effectiveFrom = isPublicWebmail ? DEFAULT_SANDBOX_FROM : rawFrom;
  const usingSandboxSender = isPublicWebmail || /@resend\.dev\b/i.test(effectiveFrom);

  return {
    provider: resendApiKey ? 'resend' : 'none',
    configured: Boolean(resendApiKey),
    usingSandboxSender,
    fromAddress: effectiveFrom,
    ignoredPublicFromDomain: isPublicWebmail ? rawFromDomain : null,
  };
}

function parseProviderErrorMessage(rawText: string): string {
  if (!rawText) return '';
  try {
    const parsed = JSON.parse(rawText) as { message?: unknown; error?: { message?: unknown } };
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      return parsed.message.trim();
    }
    if (typeof parsed.error?.message === 'string' && parsed.error.message.trim()) {
      return parsed.error.message.trim();
    }
  } catch {
    // raw text is not JSON
  }
  return rawText.trim();
}

function buildProviderFailureDetail(
  status: number,
  rawText: string,
  usingSandboxSender: boolean,
  ignoredPublicFromDomain: string | null,
): string {
  const parsedMsg = parseProviderErrorMessage(rawText);
  const clipped = parsedMsg.slice(0, 220);

  if (status === 401) {
    return `Resend rejected credentials (HTTP 401)${clipped ? `: ${clipped}` : ''}. Verify RESEND_API_KEY in server environment secrets.`;
  }

  if (status === 403) {
    if (/own email address|testing emails|only send/i.test(parsedMsg)) {
      const domainHint = ignoredPublicFromDomain
        ? `EMAIL_FROM (@${ignoredPublicFromDomain}) cannot be verified in Resend, so ForgeCore fell back to sandbox sender onboarding@resend.dev. `
        : '';
      return `Resend sandbox restriction (HTTP 403): ${domainHint}${clipped}. Verify your EMAIL_FROM domain at resend.com/domains or configure Gmail SMTP (GMAIL_USER + GMAIL_APP_PASSWORD) to send to external recipients.`;
    }
    if (/domain|verify/i.test(parsedMsg)) {
      return `Resend domain verification required (HTTP 403): ${clipped}. Verify your EMAIL_FROM domain in Resend${usingSandboxSender ? ' and set EMAIL_FROM' : ''}, or configure Gmail SMTP (GMAIL_USER + GMAIL_APP_PASSWORD).`;
    }
  }

  return `Email provider returned HTTP ${status}${clipped ? `: ${clipped}` : ''}`;
}

function createSmtpTransport(config: ResolvedSmtpConfig): SmtpTransportLike {
  if (smtpFactoryOverride) {
    return smtpFactoryOverride(config);
  }
  return nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: {
      user: config.user,
      pass: config.pass,
    },
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 8000,
  });
}

function isTransientSmtpError(err: unknown): boolean {
  const e = err as { code?: string; responseCode?: number; message?: string };
  if (e?.responseCode && (e.responseCode === 421 || e.responseCode >= 450 && e.responseCode < 500)) {
    return true;
  }
  return e?.code === 'ETIMEDOUT' || e?.code === 'ECONNRESET' || e?.code === 'EAI_AGAIN';
}

function buildSmtpFailureDetail(err: unknown, host: string): string {
  const e = err as { code?: string; responseCode?: number; message?: string };
  const msg = (e?.message || 'SMTP delivery failed.').slice(0, 220);
  if (e?.code === 'EAUTH' || e?.responseCode === 535 || /invalid login|username and password not accepted|badcredentials/i.test(msg)) {
    return `SMTP authentication failed on ${host}: ${msg}. For Gmail, enable 2-Step Verification and use a 16-character Google App Password in GMAIL_APP_PASSWORD / SMTP_PASS.`;
  }
  return `SMTP delivery failed (${host}): ${msg}`;
}

async function sendViaSmtp(
  smtp: ResolvedSmtpConfig,
  from: string,
  params: { to: string; subject: string; text: string },
): Promise<EmailDeliveryResult> {
  const transporter = createSmtpTransport(smtp);
  const maxAttempts = 2;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await transporter.sendMail({
        from,
        to: params.to,
        subject: params.subject,
        text: params.text,
      });
      return {
        status: 'delivered',
        detail: `Dispatched via SMTP (${smtp.host}).`,
      };
    } catch (err) {
      if (isTransientSmtpError(err) && attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 350 * attempt));
        continue;
      }
      return {
        status: 'failed',
        detail: buildSmtpFailureDetail(err, smtp.host),
      };
    }
  }

  return {
    status: 'failed',
    detail: `SMTP delivery failed (${smtp.host}) after retry.`,
  };
}

export async function sendPlatformEmail(params: {
  to: string;
  subject: string;
  text: string;
}): Promise<EmailDeliveryResult> {
  const status = getEmailProviderStatus();
  const smtp = resolveSmtpConfig();

  if (status.provider === 'smtp' && smtp) {
    return sendViaSmtp(smtp, status.fromAddress, params);
  }

  const apiKey = stripOuterQuotes(process.env.RESEND_API_KEY);
  if (!apiKey) {
    return {
      status: 'queued',
      detail: 'Recorded in queue (set RESEND_API_KEY or GMAIL_USER + GMAIL_APP_PASSWORD in Secrets to dispatch live emails).',
    };
  }

  const maxAttempts = 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        signal: AbortSignal.timeout(5000),
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: status.fromAddress,
          to: [params.to],
          subject: params.subject,
          text: params.text,
        }),
      });

      if (res.ok) {
        return {
          status: 'delivered',
          detail: status.ignoredPublicFromDomain
            ? `Dispatched via Resend HTTPS API (using sandbox sender onboarding@resend.dev instead of unverified ${status.ignoredPublicFromDomain}).`
            : 'Dispatched via Resend HTTPS API.',
        };
      }

      const errText = await res.text().catch(() => '');
      const isTransient = res.status === 429 || res.status >= 500;
      if (isTransient && attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 350 * attempt));
        continue;
      }

      return {
        status: 'failed',
        detail: buildProviderFailureDetail(
          res.status,
          errText,
          status.usingSandboxSender,
          status.ignoredPublicFromDomain,
        ),
      };
    } catch (err) {
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 350 * attempt));
        continue;
      }
      return {
        status: 'failed',
        detail: err instanceof Error ? err.message : 'Email delivery failed.',
      };
    }
  }

  return {
    status: 'failed',
    detail: 'Email delivery failed after retry.',
  };
}
