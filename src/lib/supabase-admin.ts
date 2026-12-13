import { createClient, type SupabaseClient } from '@supabase/supabase-js';

let cachedAdminClient: SupabaseClient | null = null;

function decodeJwtRole(token: string): string | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      role?: string;
    };
    return typeof payload.role === 'string' ? payload.role : null;
  } catch {
    return null;
  }
}

export function getPublicSupabaseConfig() {
  const supabaseUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
  const supabaseAnonKey = (
    process.env.SUPABASE_ANON_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    ''
  ).trim();
  const hasServiceKey = Boolean((process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim());

  return {
    configured: Boolean(supabaseUrl && supabaseAnonKey && hasServiceKey),
    supabaseUrl,
    supabaseAnonKey,
  };
}

export function isSupabaseServerConfigured(): boolean {
  if (cachedAdminClient) return true;
  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return Boolean(url && serviceKey);
}

export function setSupabaseAdminForTest(client: SupabaseClient | null): void {
  cachedAdminClient = client;
}

export function getServiceKeyRoleWarning(): string | null {
  if (cachedAdminClient) return null;
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!serviceKey) return 'SUPABASE_SERVICE_ROLE_KEY is missing.';
  const role = decodeJwtRole(serviceKey);
  if (role && role !== 'service_role') {
    return `SUPABASE_SERVICE_ROLE_KEY has JWT role "${role}" instead of "service_role". Paste the service_role secret key from Supabase Project Settings → API.`;
  }
  return null;
}

export function getSupabaseAdmin(): SupabaseClient {
  if (cachedAdminClient) return cachedAdminClient;

  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  if (!url || !serviceKey) {
    throw new Error(
      'Supabase server credentials (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY) are not configured.',
    );
  }

  cachedAdminClient = createClient(url, serviceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });

  return cachedAdminClient;
}
