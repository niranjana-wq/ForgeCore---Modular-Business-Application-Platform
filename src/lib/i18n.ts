export type SupportedLocale = 'en-US' | 'ta-IN';

export const LOCALE_LABELS: Record<SupportedLocale, string> = {
  'en-US': 'English',
  'ta-IN': 'தமிழ் (Tamil)',
};

export function formatLocalizedNumber(value: number, locale: SupportedLocale = 'en-US'): string {
  return new Intl.NumberFormat(locale).format(value);
}

export function formatLocalizedCurrency(
  value: number,
  locale: SupportedLocale = 'en-US',
  currency = 'USD',
): string {
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    maximumFractionDigits: 2,
  }).format(value);
}

export function formatLocalizedDate(
  input: Date | string | number,
  locale: SupportedLocale = 'en-US',
): string {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
  }).format(d);
}

export function formatLocalizedDateTime(
  input: Date | string | number,
  locale: SupportedLocale = 'en-US',
): string {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(d);
}
