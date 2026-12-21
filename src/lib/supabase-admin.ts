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

function stripOuterQuotes(value: string | undefined): string {
  return (value || '').trim().replace(/^["']|["']$/g, '').trim();
}

function normalizeHttpUrl(raw: string | undefined): string {
  const cleaned = stripOuterQuotes(raw).replace(/\/+$/, '');
  if (!cleaned) return '';
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return cleaned;
    }
    return '';
  } catch {
    return '';
  }
}

export function getSupabaseUrlValidationError(): string | null {
  if (cachedAdminClient) return null;
  const primary = stripOuterQuotes(process.env.SUPABASE_URL);
  const fallback = stripOuterQuotes(process.env.VITE_SUPABASE_URL);
  const sourceKey = primary ? 'SUPABASE_URL' : fallback ? 'VITE_SUPABASE_URL' : null;
  const raw = primary || fallback;
  if (!sourceKey || !raw) return 'SUPABASE_URL is missing.';
  if (!normalizeHttpUrl(raw)) {
    let hint = 'not a valid http:// or https:// URL';
    if (/^postgres(ql)?:\/\//i.test(raw)) hint = 'looks like a PostgreSQL database URI instead of the HTTPS Project URL';
    else if (/\s/.test(raw)) hint = 'contains spaces or line breaks';
    else if (!/^https?:\/\//i.test(raw)) hint = 'missing https:// prefix (or contains an API key / placeholder instead of the Project URL)';
    return `${sourceKey} is invalid (${hint}). Set it to https://<project-ref>.supabase.co from Supabase Project Settings → API.`;
  }
  return null;
}

export function getPublicSupabaseConfig() {
  const supabaseUrl = normalizeHttpUrl(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL);
  const supabaseAnonKey = stripOuterQuotes(
    process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY,
  );
  const hasServiceKey = Boolean(stripOuterQuotes(process.env.SUPABASE_SERVICE_ROLE_KEY));

  return {
    configured: Boolean(supabaseUrl && supabaseAnonKey && hasServiceKey),
    supabaseUrl,
    supabaseAnonKey,
  };
}

export function isSupabaseServerConfigured(): boolean {
  if (cachedAdminClient) return true;
  const url = normalizeHttpUrl(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL);
  const serviceKey = stripOuterQuotes(process.env.SUPABASE_SERVICE_ROLE_KEY);
  return Boolean(url && serviceKey);
}

export function setSupabaseAdminForTest(client: SupabaseClient | null): void {
  cachedAdminClient = client;
}

export function getServiceKeyRoleWarning(): string | null {
  if (cachedAdminClient) return null;
  const serviceKey = stripOuterQuotes(process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (!serviceKey) return 'SUPABASE_SERVICE_ROLE_KEY is missing.';
  const role = decodeJwtRole(serviceKey);
  if (role && role !== 'service_role') {
    return `SUPABASE_SERVICE_ROLE_KEY has JWT role "${role}" instead of "service_role". Paste the service_role secret key from Supabase Project Settings → API.`;
  }
  return null;
}

export function getSupabaseAdmin(): SupabaseClient {
  if (cachedAdminClient) return cachedAdminClient;

  const urlErr = getSupabaseUrlValidationError();
  const url = normalizeHttpUrl(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL);
  const serviceKey = stripOuterQuotes(process.env.SUPABASE_SERVICE_ROLE_KEY);

  if (urlErr || !url) {
    throw new Error(urlErr ?? 'SUPABASE_URL is not configured.');
  }
  if (!serviceKey) {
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
