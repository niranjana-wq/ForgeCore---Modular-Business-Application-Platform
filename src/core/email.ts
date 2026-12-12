export interface EmailDeliveryResult {
  status: 'delivered' | 'queued' | 'failed';
  detail: string;
}

export function isEmailProviderConfigured(): boolean {
  return Boolean((process.env.RESEND_API_KEY || '').trim());
}

export async function sendPlatformEmail(params: {
  to: string;
  subject: string;
  text: string;
}): Promise<EmailDeliveryResult> {
  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const from = (process.env.EMAIL_FROM || 'ForgeCore <onboarding@resend.dev>').trim();

  if (!apiKey) {
    return {
      status: 'queued',
      detail: 'Recorded in queue (set RESEND_API_KEY in Secrets to dispatch live emails).',
    };
  }

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [params.to],
        subject: params.subject,
        text: params.text,
      }),
    });

    if (res.ok) {
      return { status: 'delivered', detail: 'Dispatched via Resend HTTPS API.' };
    }
    const errText = await res.text().catch(() => '');
    const domainHint =
      res.status === 403 && /domain|verify/i.test(errText)
        ? ' Verify your EMAIL_FROM domain in Resend or use onboarding@resend.dev for testing.'
        : '';
    return {
      status: 'failed',
      detail: `Email provider returned HTTP ${res.status}${errText ? `: ${errText.slice(0, 120)}` : ''}${domainHint}`,
    };
  } catch (err) {
    return {
      status: 'failed',
      detail: err instanceof Error ? err.message : 'Email delivery failed.',
    };
  }
}
