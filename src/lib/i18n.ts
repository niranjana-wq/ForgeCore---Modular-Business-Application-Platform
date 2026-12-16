export type SupportedLocale = 'en-US' | 'ta-IN';

export const LOCALE_LABELS: Record<SupportedLocale, string> = {
  'en-US': 'English',
  'ta-IN': 'தமிழ் (Tamil)',
};

export type UiTranslationKey =
  | 'nav.overview'
  | 'nav.organizations'
  | 'nav.access'
  | 'nav.records'
  | 'nav.sync'
  | 'nav.outbox'
  | 'nav.security'
  | 'nav.account'
  | 'shell.workspaceTenant'
  | 'shell.inbox'
  | 'shell.refresh'
  | 'shell.language';

const UI_TRANSLATIONS: Record<SupportedLocale, Record<UiTranslationKey, string>> = {
  'en-US': {
    'nav.overview': 'Overview',
    'nav.organizations': 'Organizations',
    'nav.access': 'Roles & Permissions',
    'nav.records': 'Variations & Records',
    'nav.sync': 'Sync & Devices',
    'nav.outbox': 'Outbox & Adapters',
    'nav.security': 'Audit & Security',
    'nav.account': 'Account Settings',
    'shell.workspaceTenant': 'Workspace Tenant',
    'shell.inbox': 'Inbox',
    'shell.refresh': 'Refresh',
    'shell.language': 'Language',
  },
  'ta-IN': {
    'nav.overview': 'மேலோட்டம்',
    'nav.organizations': 'நிறுவனங்கள்',
    'nav.access': 'பங்குகள் & அனுமதிகள்',
    'nav.records': 'மாறுபாடுகள் & பதிவுகள்',
    'nav.sync': 'ஒத்திசைவு & சாதனங்கள்',
    'nav.outbox': 'அவுட்பாக்ஸ் & இணைப்புகள்',
    'nav.security': 'தணிக்கை & பாதுகாப்பு',
    'nav.account': 'கணக்கு அமைப்புகள்',
    'shell.workspaceTenant': 'பணியிட நிறுவனம்',
    'shell.inbox': 'அஞ்சல் பெட்டி',
    'shell.refresh': 'புதுப்பி',
    'shell.language': 'மொழி',
  },
};

export function t(locale: SupportedLocale, key: UiTranslationKey): string {
  return UI_TRANSLATIONS[locale]?.[key] ?? UI_TRANSLATIONS['en-US'][key];
}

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
