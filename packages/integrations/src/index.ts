import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';

export interface IntegrationExecutionResult {
  ok: boolean;
  transient: boolean;
  statusCode?: number;
  detail: string;
}

export interface IntegrationAdapter {
  readonly adapterKey: string;
  execute(params: {
    organizationId: number;
    endpoint: string;
    payload: Record<string, unknown>;
    correlationId: string;
    credentials?: Record<string, string>;
  }): Promise<IntegrationExecutionResult>;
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

export function validateEndpointUrl(raw: string): string | null {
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
      host === 'metadata.google.internal' ||
      isPrivateIpAddress(host)
    ) {
      return 'Endpoint host cannot point to loopback, local, metadata, or private network addresses.';
    }
    return null;
  } catch {
    return 'Endpoint must be a valid URL.';
  }
}

export async function assertSafePublicEndpoint(rawUrl: string): Promise<void> {
  const staticErr = validateEndpointUrl(rawUrl);
  if (staticErr) throw new Error(staticErr);
  const parsed = new URL(rawUrl);
  if (net.isIP(parsed.hostname)) {
    if (isPrivateIpAddress(parsed.hostname)) {
      throw new Error('Endpoint IP cannot point to a private or loopback network.');
    }
    return;
  }
  const records = await dns.lookup(parsed.hostname, { all: true });
  for (const r of records) {
    if (isPrivateIpAddress(r.address)) {
      throw new Error('Endpoint DNS resolved to a private or loopback IP address.');
    }
  }
}

export function signWebhook(payloadBody: string, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(payloadBody).digest('hex')}`;
}

export function verifyWebhookSignature(payloadBody: string, signatureHeader: string, secret: string): boolean {
  const expected = signWebhook(payloadBody, secret);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHeader.trim(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function encryptCredential(plaintext: string, encryptionKey: string): string {
  const key = crypto.createHash('sha256').update(encryptionKey).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptCredential(ciphertext: string, encryptionKey: string): string {
  const [ivB64, tagB64, dataB64] = ciphertext.split('.');
  if (!ivB64 || !tagB64 || !dataB64) {
    throw new Error('Malformed encrypted credential payload.');
  }
  const key = crypto.createHash('sha256').update(encryptionKey).digest();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64url')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}
