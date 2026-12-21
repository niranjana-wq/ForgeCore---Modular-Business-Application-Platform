import { createClient, type SupabaseClient } from '@supabase/supabase-js';

let cachedAdminClient: SupabaseClient | null = null;

function decodeJwtClaims(token: string): { role: string | null; ref: string | null } {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return { role: null, ref: null };
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      role?: string;
      ref?: string;
    };
    return {
      role: typeof payload.role === 'string' ? payload.role : null,
      ref: typeof payload.ref === 'string' ? payload.ref : null,
    };
  } catch {
    return { role: null, ref: null };
  }
}

function extractSupabaseProjectRef(url: string): string | null {
  if (!url) return null;
  try {
    const hostname = new URL(url).hostname;
    const match = hostname.match(/^([a-z0-9-]+)\.supabase\.co$/i);
    return match ? match[1] : null;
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

function resolveSupabaseUrlSource(): { sourceKey: string | null; raw: string } {
  const override = stripOuterQuotes(process.env.SUPABASE_PROJECT_URL);
  if (override) return { sourceKey: 'SUPABASE_PROJECT_URL', raw: override };
  const primary = stripOuterQuotes(process.env.SUPABASE_URL);
  if (primary) return { sourceKey: 'SUPABASE_URL', raw: primary };
  const fallback = stripOuterQuotes(process.env.VITE_SUPABASE_URL);
  if (fallback) return { sourceKey: 'VITE_SUPABASE_URL', raw: fallback };
  return { sourceKey: null, raw: '' };
}

function resolveSupabaseAnonKeySource(): { sourceKey: string | null; raw: string } {
  const devOverride = stripOuterQuotes(process.env.SUPABASE_DEV_ANON_KEY);
  if (devOverride) return { sourceKey: 'SUPABASE_DEV_ANON_KEY', raw: devOverride };
  const primary = stripOuterQuotes(process.env.SUPABASE_ANON_KEY);
  if (primary) return { sourceKey: 'SUPABASE_ANON_KEY', raw: primary };
  const fallback = stripOuterQuotes(process.env.VITE_SUPABASE_ANON_KEY);
  if (fallback) return { sourceKey: 'VITE_SUPABASE_ANON_KEY', raw: fallback };
  return { sourceKey: null, raw: '' };
}

function resolveSupabaseServiceKeySource(): { sourceKey: string | null; raw: string } {
  const shortOverride = stripOuterQuotes(process.env.DEV_SVC_KEY);
  if (shortOverride) return { sourceKey: 'DEV_SVC_KEY', raw: shortOverride };
  const devOverride = stripOuterQuotes(process.env.SUPABASE_DEV_SERVICE_ROLE_KEY);
  if (devOverride) return { sourceKey: 'SUPABASE_DEV_SERVICE_ROLE_KEY', raw: devOverride };
  const primary = stripOuterQuotes(process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (primary) return { sourceKey: 'SUPABASE_SERVICE_ROLE_KEY', raw: primary };
  return { sourceKey: null, raw: '' };
}

export function getSupabaseUrlValidationError(): string | null {
  if (cachedAdminClient) return null;
  const { sourceKey, raw } = resolveSupabaseUrlSource();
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
  const supabaseUrl = normalizeHttpUrl(resolveSupabaseUrlSource().raw);
  const supabaseAnonKey = resolveSupabaseAnonKeySource().raw;
  const hasServiceKey = Boolean(resolveSupabaseServiceKeySource().raw);

  return {
    configured: Boolean(supabaseUrl && supabaseAnonKey && hasServiceKey),
    supabaseUrl,
    supabaseAnonKey,
  };
}

export function isSupabaseServerConfigured(): boolean {
  if (cachedAdminClient) return true;
  const url = normalizeHttpUrl(resolveSupabaseUrlSource().raw);
  const serviceKey = resolveSupabaseServiceKeySource().raw;
  return Boolean(url && serviceKey);
}

export function setSupabaseAdminForTest(client: SupabaseClient | null): void {
  cachedAdminClient = client;
}

export function getServiceKeyRoleWarning(): string | null {
  if (cachedAdminClient) return null;
  const { sourceKey, raw: serviceKey } = resolveSupabaseServiceKeySource();
  if (!sourceKey || !serviceKey) return 'SUPABASE_SERVICE_ROLE_KEY is missing.';
  const { role, ref } = decodeJwtClaims(serviceKey);
  if (role && role !== 'service_role') {
    return `${sourceKey} has JWT role "${role}" instead of "service_role". Paste the service_role secret key from Supabase Project Settings → API.`;
  }
  const urlRef = extractSupabaseProjectRef(normalizeHttpUrl(resolveSupabaseUrlSource().raw));
  if (ref && urlRef && ref !== urlRef) {
    return `${sourceKey} belongs to project "${ref}" instead of "${urlRef}". Paste the service_role key from project "${urlRef}".`;
  }
  return null;
}

export function getSupabaseAdmin(): SupabaseClient {
  if (cachedAdminClient) return cachedAdminClient;

  const urlErr = getSupabaseUrlValidationError();
  const url = normalizeHttpUrl(resolveSupabaseUrlSource().raw);
  const serviceKey = resolveSupabaseServiceKeySource().raw;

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
