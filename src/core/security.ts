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
  'encryption_key',
  'smtp_pass',
  'app_password',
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
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (
    normalized === '127.0.0.1' ||
    normalized === '0.0.0.0' ||
    normalized === '::1' ||
    normalized === '::' ||
    normalized === '0:0:0:0:0:0:0:1' ||
    normalized === '0:0:0:0:0:0:0:0'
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
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }

  if (net.isIPv6(normalized)) {
    // Handle IPv4-mapped IPv6 in both dotted (::ffff:127.0.0.1) and hex (::ffff:7f00:1) forms
    if (normalized.startsWith('::ffff:')) {
      const suffix = normalized.slice('::ffff:'.length);
      if (net.isIPv4(suffix)) {
        return isPrivateIpAddress(suffix);
      }
      const hexParts = suffix.split(':');
      if (hexParts.length === 2) {
        const hi = Number.parseInt(hexParts[0], 16);
        const lo = Number.parseInt(hexParts[1], 16);
        if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
          const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
          return isPrivateIpAddress(ipv4);
        }
      }
      return true;
    }

    const firstHextet = Number.parseInt(normalized.split(':')[0] || '0', 16);
    // ULA fc00::/7 (0xfc00..0xfdff) and Link-local fe80::/10 (0xfe80..0xfebf) and Multicast ff00::/8
    if (
      (firstHextet >= 0xfc00 && firstHextet <= 0xfdff) ||
      (firstHextet >= 0xfe80 && firstHextet <= 0xfebf) ||
      firstHextet >= 0xff00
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

export function resolveWebhookSigningSecret(explicitSecret?: string): string {
  const secret = (
    explicitSecret ||
    process.env.FORGECORE_WEBHOOK_SECRET ||
    process.env.WEBHOOK_SIGNING_SECRET ||
    process.env.FORGECORE_ENCRYPTION_KEY ||
    ''
  ).trim();

  if (!secret) {
    if (process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging') {
      throw new Error('FORGECORE_WEBHOOK_SECRET must be configured in staging/production.');
    }
    return 'forgecore-dev-signing';
  }
  return secret;
}

export function signWebhookPayload(payloadBody: string, secret?: string): string {
  const signingKey = resolveWebhookSigningSecret(secret);
  const digest = crypto.createHmac('sha256', signingKey).update(payloadBody).digest('hex');
  return `sha256=${digest}`;
}

export function verifyWebhookSignature(
  payloadBody: string,
  signatureHeader: string,
  secret?: string,
): boolean {
  const expected = signWebhookPayload(payloadBody, secret);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHeader.trim(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function resolveEncryptionKey(explicitKey?: string): Buffer {
  const raw = (
    explicitKey ||
    process.env.FORGECORE_ENCRYPTION_KEY ||
    process.env.FORGECORE_WEBHOOK_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    ''
  ).trim();

  if (!raw) {
    if (process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging') {
      throw new Error('FORGECORE_ENCRYPTION_KEY must be configured in staging/production.');
    }
    return crypto.createHash('sha256').update('forgecore-dev-encryption-key').digest();
  }

  return crypto.createHash('sha256').update(raw).digest();
}

export function encryptCredential(plaintext: string, explicitKey?: string): string {
  const key = resolveEncryptionKey(explicitKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${authTag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

export function decryptCredential(ciphertext: string, explicitKey?: string): string {
  const parts = ciphertext.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted credential format.');
  }
  const key = resolveEncryptionKey(explicitKey);
  const iv = Buffer.from(parts[1], 'base64url');
  const authTag = Buffer.from(parts[2], 'base64url');
  const data = Buffer.from(parts[3], 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

export function hashCredentialOrToken(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

export function parseOrganizationHeader(rawOrgHeader: string | string[] | undefined): number | null {
  const value = Array.isArray(rawOrgHeader) ? rawOrgHeader[0] : rawOrgHeader;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return null;
  return parsed;
}
