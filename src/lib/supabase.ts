import { createClient, type Session, type SupabaseClient, type User } from '@supabase/supabase-js';

export interface SupabaseAuthConfig {
  configured: boolean;
  supabaseUrl: string;
  supabaseAnonKey: string;
}

let cachedClient: SupabaseClient | null = null;
let cachedConfig: SupabaseAuthConfig | null = null;
let initPromise: Promise<{ client: SupabaseClient | null; configured: boolean }> | null = null;

function normalizeSupabaseUrl(raw: string | undefined): string {
  const cleaned = (raw || '').trim().replace(/^["']|["']$/g, '').trim().replace(/\/+$/, '');
  if (!cleaned) return '';
  try {
    const parsed = new URL(cleaned);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? cleaned : '';
  } catch {
    return '';
  }
}

export async function initSupabaseClient(forceRefresh = false): Promise<{
  client: SupabaseClient | null;
  configured: boolean;
}> {
  if (!forceRefresh && cachedClient && cachedConfig?.configured) {
    return { client: cachedClient, configured: cachedConfig.configured };
  }
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const envUrl = normalizeSupabaseUrl(import.meta.env.VITE_SUPABASE_URL);
    const envAnonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY ?? '').trim().replace(/^["']|["']$/g, '').trim();

    let supabaseUrl = envUrl;
    let supabaseAnonKey = envAnonKey;
    let configured = Boolean(supabaseUrl && supabaseAnonKey);

    try {
      const res = await fetch('/api/v1/auth/config', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      if (res.ok) {
        const text = await res.text();
        try {
          const data = JSON.parse(text) as Partial<SupabaseAuthConfig>;
          if (!supabaseUrl && data.supabaseUrl) supabaseUrl = normalizeSupabaseUrl(data.supabaseUrl);
          if (!supabaseAnonKey && data.supabaseAnonKey) {
            supabaseAnonKey = data.supabaseAnonKey.trim().replace(/^["']|["']$/g, '').trim();
          }
          configured = Boolean(data.configured && supabaseUrl && supabaseAnonKey);
        } catch {
          // Ignore non-JSON response while dev server is booting
        }
      }
    } catch {
      // Fallback to Vite compile-time env vars if server config endpoint is unavailable
    }

    cachedConfig = {
      configured,
      supabaseUrl,
      supabaseAnonKey,
    };

    if (configured && supabaseUrl && supabaseAnonKey) {
      if (!cachedClient) {
        cachedClient = createClient(supabaseUrl, supabaseAnonKey, {
          auth: {
            autoRefreshToken: true,
            persistSession: true,
            detectSessionInUrl: true,
          },
        });
      }
    } else {
      cachedClient = null;
    }

    return { client: cachedClient, configured };
  })();

  try {
    return await initPromise;
  } finally {
    initPromise = null;
  }
}

export function getSupabaseClient(): SupabaseClient | null {
  return cachedClient;
}

export async function getActiveSession(): Promise<Session | null> {
  const { client } = await initSupabaseClient();
  if (!client) return null;
  const { data } = await client.auth.getSession();
  return data.session ?? null;
}

export async function signInWithEmail(email: string, password: string): Promise<User> {
  const { client, configured } = await initSupabaseClient(!cachedClient);
  if (!client || !configured) {
    throw new Error(
      'Supabase is not configured yet. Set SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY in Secrets.',
    );
  }

  const { data, error } = await client.auth.signInWithPassword({
    email: email.trim(),
    password,
  });

  if (error) {
    if (/email not confirmed/i.test(error.message)) {
      throw new Error(
        'This email is still marked unconfirmed in Supabase Auth. Confirm or delete the pending user in Supabase Dashboard → Authentication → Users, or create a new account.',
      );
    }
    throw new Error(error.message);
  }
  if (!data.user) {
    throw new Error('Authentication failed. No user returned.');
  }
  return data.user;
}

export async function signUpWithEmail(
  email: string,
  password: string,
  fullName?: string,
): Promise<{ user: User | null; session: Session | null; needsEmailConfirmation: boolean }> {
  const { client, configured } = await initSupabaseClient(!cachedClient);
  if (!client || !configured) {
    throw new Error(
      'Supabase is not configured yet. Set SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY in Secrets.',
    );
  }

  const registerRes = await fetch('/api/v1/auth/register', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: email.trim(),
      password,
      fullName: fullName?.trim() || undefined,
    }),
  });

  if (!registerRes.ok) {
    const raw = await registerRes.text();
    let errMsg = `Account registration failed (HTTP ${registerRes.status}).`;
    try {
      const errBody = JSON.parse(raw) as { error?: { message?: string } };
      if (errBody?.error?.message) errMsg = errBody.error.message;
    } catch {
      if (registerRes.status >= 502) {
        errMsg = 'Server is still starting up. Please wait a second and try again.';
      }
    }
    throw new Error(errMsg);
  }

  return {
    user: null,
    session: null,
    needsEmailConfirmation: true,
  };
}

export async function updateAccountPassword(newPassword: string): Promise<void> {
  const { client, configured } = await initSupabaseClient(!cachedClient);
  if (!client || !configured) {
    throw new Error('Supabase client is not initialized.');
  }
  const { error } = await client.auth.updateUser({ password: newPassword });
  if (error) {
    throw new Error(error.message);
  }
}

export async function requestPasswordReset(email: string): Promise<void> {
  const { client, configured } = await initSupabaseClient(!cachedClient);
  if (!client || !configured) {
    throw new Error('Supabase is not configured yet.');
  }
  const redirectTo = typeof window !== 'undefined' ? window.location.origin : undefined;
  const { error } = await client.auth.resetPasswordForEmail(email.trim(), {
    redirectTo,
  });
  if (error) {
    throw new Error(error.message);
  }
}

export async function logOut(): Promise<void> {
  const { client } = await initSupabaseClient();
  if (!client) return;
  await client.auth.signOut();
}

export async function authFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const session = await getActiveSession();
  const headers = new Headers(init.headers);

  if (session?.access_token) {
    headers.set('Authorization', `Bearer ${session.access_token}`);
  }
  if (!headers.has('Content-Type') && init.body) {
    headers.set('Content-Type', 'application/json');
  }

  return fetch(input, {
    ...init,
    credentials: init.credentials ?? 'same-origin',
    headers,
  });
}
