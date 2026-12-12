import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';

const SENSITIVE_KEY_FRAGMENTS = [
  'password',
  'secret',
  'token',
  'apikey',
  'api_key',
  'authorization',
  'credential',
  'service_role',
];

export function scrubMetadata(input: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    const lower = key.toLowerCase();
    if (SENSITIVE_KEY_FRAGMENTS.some((frag) => lower.includes(frag))) {
      clean[key] = '[REDACTED]';
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      clean[key] = scrubMetadata(value as Record<string, unknown>);
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

export function isPrivateIpAddress(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    normalized === '127.0.0.1' ||
    normalized === '0.0.0.0' ||
    normalized === '::1' ||
    normalized === '::'
  ) {
    return true;
  }

  if (net.isIPv4(normalized)) {
    const [a, b] = normalized.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  if (net.isIPv6(normalized)) {
    if (
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe80') ||
      normalized.startsWith('::ffff:127.') ||
      normalized.startsWith('::ffff:10.') ||
      normalized.startsWith('::ffff:192.168.') ||
      normalized.startsWith('::ffff:169.254.')
    ) {
      return true;
    }
  }

  return false;
}

export function validateWebhookEndpoint(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return 'Endpoint URL must use http or https.';
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      isPrivateIpAddress(host)
    ) {
      return 'Endpoint host cannot point to loopback, local, or private network addresses.';
    }
    return null;
  } catch {
    return 'Endpoint must be a valid URL.';
  }
}

export async function assertPublicWebhookTarget(rawUrl: string): Promise<void> {
  const staticErr = validateWebhookEndpoint(rawUrl);
  if (staticErr) {
    throw new Error(staticErr);
  }
  const parsed = new URL(rawUrl);
  if (net.isIP(parsed.hostname)) {
    if (isPrivateIpAddress(parsed.hostname)) {
      throw new Error('Endpoint IP cannot point to a private or loopback network.');
    }
    return;
  }
  const records = await dns.lookup(parsed.hostname, { all: true });
  if (records.some((rec) => isPrivateIpAddress(rec.address))) {
    throw new Error('Resolved endpoint IP cannot point to a private or loopback network.');
  }
}

export function signWebhookPayload(payloadBody: string, secret?: string): string {
  const signingKey =
    (secret || process.env.WEBHOOK_SIGNING_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || 'forgecore-dev-signing').trim();
  const digest = crypto.createHmac('sha256', signingKey).update(payloadBody).digest('hex');
  return `sha256=${digest}`;
}

export function parseOrganizationHeader(rawOrgHeader: string | string[] | undefined): number | null {
  const value = Array.isArray(rawOrgHeader) ? rawOrgHeader[0] : rawOrgHeader;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return null;
  return parsed;
}
