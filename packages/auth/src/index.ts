import crypto from 'node:crypto';

export interface AuthenticatedIdentity {
  uid: string;
  email: string;
  displayName?: string;
  provider: string;
  tokenExpiresAt?: number;
  sessionId?: string;
}

export interface IdentityProviderAdapter {
  readonly providerName: string;
  verifyAccessToken(token: string): Promise<AuthenticatedIdentity | null>;
  revokeSession?(sessionId: string, uid: string): Promise<void>;
}

export class SessionRevocationStore {
  private readonly revokedSessions = new Map<string, number>();

  revoke(tokenOrSessionId: string, ttlSeconds = 86400): void {
    const hash = hashToken(tokenOrSessionId);
    this.revokedSessions.set(hash, Date.now() + ttlSeconds * 1000);
  }

  isRevoked(tokenOrSessionId: string): boolean {
    const hash = hashToken(tokenOrSessionId);
    const expiresAt = this.revokedSessions.get(hash);
    if (!expiresAt) return false;
    if (Date.now() > expiresAt) {
      this.revokedSessions.delete(hash);
      return false;
    }
    return true;
  }
}

export function hashToken(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

export function generateScopedApiKey(): { rawKey: string; prefix: string; hash: string } {
  const secretPart = crypto.randomBytes(24).toString('base64url');
  const rawKey = `fc_live_${secretPart}`;
  return {
    rawKey,
    prefix: rawKey.slice(0, 16),
    hash: hashToken(rawKey),
  };
}

export function isTokenExpired(identity: AuthenticatedIdentity, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  if (!identity.tokenExpiresAt) return false;
  return identity.tokenExpiresAt <= nowSeconds;
}
