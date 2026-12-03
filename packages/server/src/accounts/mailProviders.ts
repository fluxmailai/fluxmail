import { EmailError, isEmailError } from '@fluxmail/core';

/**
 * Mail providers whose IMAP and SMTP settings Fluxmail knows. `accounts add imap`
 * fills these servers in when they are left out. The list matches the one
 * Fluxmail Cloud uses for its mailbox setup form.
 */
export interface ImapMailProvider {
  id: 'icloud' | 'yahoo' | 'aol' | 'fastmail';
  name: string;
  /** The kind of password the provider requires for IMAP, with its article. */
  password: string;
  help: string;
  domains: readonly string[];
  imap: { host: string; port: number };
  smtp: { host: string; port: number };
  /** The provider files its own copy of mail sent over SMTP in the Sent folder. */
  savesSentMail?: boolean;
}

// The Yahoo country domains are the yahoo.<country> names whose mail exchangers
// are Yahoo's. Yahoo Japan is a separate service with its own servers.
const YAHOO_DOMAINS = [
  'yahoo.com',
  'myyahoo.com',
  'ymail.com',
  'rocketmail.com',
  ...[
    'at',
    'be',
    'bg',
    'ca',
    'cl',
    'co.id',
    'co.il',
    'co.in',
    'co.kr',
    'co.nl',
    'co.nz',
    'co.th',
    'co.uk',
    'co.za',
    'com.ar',
    'com.au',
    'com.br',
    'com.co',
    'com.hk',
    'com.hr',
    'com.mx',
    'com.my',
    'com.pe',
    'com.ph',
    'com.sg',
    'com.tr',
    'com.tw',
    'com.ua',
    'com.ve',
    'com.vn',
    'cz',
    'de',
    'dk',
    'ee',
    'es',
    'fi',
    'fr',
    'gr',
    'hu',
    'ie',
    'in',
    'it',
    'lt',
    'lv',
    'nl',
    'no',
    'pl',
    'pt',
    'ro',
    'se',
    'sk',
  ].map((country) => `yahoo.${country}`),
];

export const IMAP_MAIL_PROVIDERS: readonly ImapMailProvider[] = [
  {
    id: 'icloud',
    name: 'iCloud Mail',
    password: 'an app-specific password',
    help: 'https://support.apple.com/en-us/102654',
    domains: ['icloud.com', 'me.com', 'mac.com'],
    imap: { host: 'imap.mail.me.com', port: 993 },
    smtp: { host: 'smtp.mail.me.com', port: 587 },
  },
  {
    id: 'yahoo',
    name: 'Yahoo Mail',
    password: 'an app password',
    help: 'https://help.yahoo.com/kb/SLN15241.html',
    domains: YAHOO_DOMAINS,
    imap: { host: 'imap.mail.yahoo.com', port: 993 },
    smtp: { host: 'smtp.mail.yahoo.com', port: 465 },
    savesSentMail: true,
  },
  {
    id: 'aol',
    name: 'AOL Mail',
    password: 'an app password',
    help: 'https://help.aol.com/articles/create-and-manage-app-password',
    domains: ['aol.com', 'aim.com'],
    imap: { host: 'imap.aol.com', port: 993 },
    smtp: { host: 'smtp.aol.com', port: 465 },
    savesSentMail: true,
  },
  {
    id: 'fastmail',
    name: 'Fastmail',
    password: 'an app password',
    help: 'https://www.fastmail.help/hc/en-us/articles/360058752854-App-passwords',
    domains: ['fastmail.com', 'fastmail.fm'],
    imap: { host: 'imap.fastmail.com', port: 993 },
    smtp: { host: 'smtp.fastmail.com', port: 465 },
  },
];

/**
 * Google and Microsoft mailboxes connect through their own sign-in instead of
 * IMAP. Microsoft has turned off password sign-in for Outlook.com IMAP.
 */
export interface SignInMailProvider {
  provider: 'gmail' | 'outlook';
  name: string;
  domains: readonly string[];
  imapHosts: readonly string[];
}

export const SIGN_IN_MAIL_PROVIDERS: readonly SignInMailProvider[] = [
  { provider: 'gmail', name: 'Gmail', domains: ['gmail.com', 'googlemail.com'], imapHosts: ['imap.gmail.com'] },
  {
    provider: 'outlook',
    name: 'Outlook',
    domains: ['outlook.com', 'hotmail.com', 'hotmail.co.uk', 'live.com', 'msn.com'],
    imapHosts: ['outlook.office365.com', 'imap-mail.outlook.com'],
  },
];

function emailDomain(email: string): string {
  return email.includes('@') ? email.split('@').pop()!.trim().toLowerCase() : '';
}

/** The known provider for a mailbox address, by its domain. */
export function imapProviderForEmail(email: string): ImapMailProvider | undefined {
  const domain = emailDomain(email);
  return IMAP_MAIL_PROVIDERS.find((provider) => provider.domains.includes(domain));
}

/** The known provider whose IMAP server this is, for an address on a custom domain. */
export function imapProviderForHost(host: string): ImapMailProvider | undefined {
  const name = host.trim().toLowerCase();
  return IMAP_MAIL_PROVIDERS.find((provider) => provider.imap.host === name);
}

/** The known provider for a name given in place of gmail, outlook or imap, such as "icloud". */
export function imapProviderForName(name: string): ImapMailProvider | undefined {
  const value = name.trim().toLowerCase();
  return IMAP_MAIL_PROVIDERS.find((provider) => provider.id === value);
}

/**
 * Whether a new mailbox should append its sent mail to the Sent folder. Yahoo
 * and AOL file their own copy of mail sent through their SMTP servers, so a
 * second copy would leave duplicates.
 */
export function defaultSaveSent(smtpHost: string): boolean {
  const name = smtpHost.trim().toLowerCase();
  return !IMAP_MAIL_PROVIDERS.some((provider) => provider.savesSentMail && provider.smtp.host === name);
}

/** The sign-in provider for an address or IMAP server, when one would connect the mailbox better. */
export function signInProviderFor(email: string, imapHost = ''): SignInMailProvider | undefined {
  const domain = emailDomain(email);
  const host = imapHost.trim().toLowerCase();
  return SIGN_IN_MAIL_PROVIDERS.find(
    (provider) => provider.domains.includes(domain) || provider.imapHosts.includes(host),
  );
}

function imapSetupAuthHint(email: string, imapHost: string, phase: string | undefined): string {
  if (phase === 'smtp') {
    return 'The IMAP server accepted the login, but the SMTP server rejected it. Check the SMTP username and password.';
  }
  const signIn = signInProviderFor(email, imapHost);
  if (signIn) {
    const signInName = signIn.provider === 'gmail' ? 'Google' : 'Microsoft';
    return `${signIn.name} mailboxes connect through ${signInName} sign-in. Add this mailbox with the ${signIn.provider} provider instead of imap.`;
  }
  const known = imapProviderForHost(imapHost) ?? imapProviderForEmail(email);
  if (known) {
    return `${known.name} requires ${known.password} instead of your regular password. See ${known.help} to create one.`;
  }
  return 'Check the username and password. If your provider uses app passwords, use one instead of your regular password.';
}

/**
 * Add the likely fix to a login the mail server rejected while someone checks
 * credentials they just entered for a new or reconnected mailbox.
 */
export function explainImapSetupError(error: unknown, email: string, imapHost: string): unknown {
  if (!isEmailError(error) || error.code !== 'auth_expired') return error;
  const hint = imapSetupAuthHint(email, imapHost, error.failure?.phase);
  return new EmailError(error.code, `${error.message.replace(/\.+$/, '')}. ${hint}`, error.data, error.failure);
}
