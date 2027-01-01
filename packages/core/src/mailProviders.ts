/**
 * Mail providers whose IMAP and SMTP settings Fluxmail knows, and the Google
 * and Microsoft mailboxes that connect through sign-in instead of IMAP.
 *
 * Fluxmail Cloud's mailbox form and self-hosted `accounts add imap` both fill
 * in servers from this list, and Cloud's setup telemetry names these providers
 * instead of recording hostnames. Provider names, password wording and help
 * links are shared too. The module imports nothing, so browser bundles can use it.
 */

// The Yahoo country domains are the yahoo.<country> names whose mail exchangers
// are Yahoo's. Yahoo Japan is a separate service with its own servers.
const yahooCountries = [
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
] as const;

export interface MailServer {
  host: string;
  port: number;
}

/** Every known provider's id. Adding a provider means adding its id here first. */
export const mailProviderIds = ['icloud', 'yahoo', 'aol', 'fastmail', 'sky'] as const;

export type MailProviderId = (typeof mailProviderIds)[number];

export interface MailProvider {
  id: MailProviderId;
  name: string;
  /** The password the provider requires for IMAP, such as "an app password". */
  password: string;
  /** The provider's article about that password. */
  help: string;
  /**
   * What to do when the server rejects the password, for a provider that takes
   * the account's own one. Without this, the password is one the user creates.
   */
  accountPasswordHelp?: string;
  domains: readonly string[];
  /** Suffixes of the provider's mail exchangers, for custom domains it hosts. */
  exchangers?: readonly string[];
  imap: MailServer;
  smtp: MailServer;
  /** The provider files its own copy of mail sent over SMTP in the Sent folder. */
  savesSentMail?: boolean;
}

export const mailProviders: readonly MailProvider[] = [
  {
    id: 'icloud',
    name: 'iCloud Mail',
    password: 'an app-specific password',
    help: 'https://support.apple.com/en-us/102654',
    domains: ['icloud.com', 'me.com', 'mac.com'],
    // iCloud+ custom email domains point their MX records here.
    exchangers: ['mail.icloud.com'],
    imap: { host: 'imap.mail.me.com', port: 993 },
    smtp: { host: 'smtp.mail.me.com', port: 587 },
  },
  {
    id: 'yahoo',
    name: 'Yahoo Mail',
    password: 'an app password',
    help: 'https://help.yahoo.com/kb/SLN15241.html',
    domains: ['yahoo.com', 'myyahoo.com', 'ymail.com', 'rocketmail.com', ...yahooCountries.map((c) => `yahoo.${c}`)],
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
    // Domains hosted at Fastmail point their MX records here.
    exchangers: ['messagingengine.com'],
    imap: { host: 'imap.fastmail.com', port: 993 },
    smtp: { host: 'smtp.fastmail.com', port: 465 },
  },
  {
    // Yahoo runs these mailboxes, but Sky withdrew app passwords for them in
    // 2026. Its own servers take the Sky iD password.
    id: 'sky',
    name: 'Sky Mail',
    password: 'your Sky iD password',
    help: 'https://www.sky.com/help/articles/getting-started-with-sky-yahoo-mail',
    accountPasswordHelp: 'If it is correct, select Unlock your emails on the Sky help page, then try again.',
    domains: ['sky.com'],
    imap: { host: 'imap.tools.sky.com', port: 993 },
    smtp: { host: 'smtp.tools.sky.com', port: 465 },
  },
];

export interface SignInProvider {
  id: 'gmail' | 'outlook';
  /** The company whose sign-in the mailbox uses. */
  name: 'Google' | 'Microsoft';
  domains: readonly string[];
  imapHosts: readonly string[];
  exchangers: readonly string[];
}

export type SignInProviderId = SignInProvider['id'];

/**
 * Google and Microsoft mailboxes connect through their own sign-in instead of
 * IMAP. Microsoft has turned off password sign-in for Outlook.com IMAP.
 */
export const signInProviders: readonly SignInProvider[] = [
  {
    id: 'gmail',
    name: 'Google',
    domains: ['gmail.com', 'googlemail.com'],
    imapHosts: ['imap.gmail.com'],
    exchangers: ['google.com', 'googlemail.com'],
  },
  {
    id: 'outlook',
    name: 'Microsoft',
    domains: ['outlook.com', 'hotmail.com', 'hotmail.co.uk', 'live.com', 'msn.com'],
    imapHosts: ['outlook.office365.com', 'imap-mail.outlook.com'],
    exchangers: ['outlook.com'],
  },
];

// Server names match as typed, ignoring case and surrounding space. Mail exchangers from DNS may end in a dot.
const normalizeHost = (host: string) => host.trim().toLowerCase();
const normalizeExchanger = (exchanger: string) => normalizeHost(exchanger).replace(/\.$/, '');

/** The lowercased domain of a mailbox address, or an empty string without one. */
export const emailDomain = (email: string): string =>
  email.includes('@') ? email.split('@').pop()!.trim().toLowerCase() : '';

/** The known provider for a mailbox address, by its domain. */
export function emailMailProvider(email: string): MailProvider | undefined {
  const domain = email.includes('@') ? email.split('@').pop()!.toLowerCase() : '';
  return mailProviders.find((provider) => provider.domains.includes(domain));
}

/** The known provider whose IMAP server this is. */
export function hostMailProvider(host: string): MailProvider | undefined {
  const name = normalizeHost(host);
  return mailProviders.find((provider) => provider.imap.host === name);
}

/** The known provider whose SMTP server this is. */
export function smtpHostMailProvider(host: string): MailProvider | undefined {
  const name = normalizeHost(host);
  return mailProviders.find((provider) => provider.smtp.host === name);
}

/** The known provider whose mail exchangers serve a domain, for a custom domain it hosts. */
export function exchangerMailProvider(exchanger: string): MailProvider | undefined {
  const host = normalizeExchanger(exchanger);
  return mailProviders.find((provider) => provider.exchangers?.some((suffix) => host.endsWith(`.${suffix}`)));
}

/** Whether the provider files its own copy of mail sent over SMTP, so a second copy would duplicate it. */
export const savesSentMail = (provider?: MailProvider): boolean => !!provider?.savesSentMail;

/**
 * Whether a new mailbox should append sent mail to its Sent folder. Yahoo and
 * AOL file their own copy of mail sent through their SMTP servers.
 */
export const defaultSaveSent = (smtpHost: string): boolean => !savesSentMail(smtpHostMailProvider(smtpHost));

/** Whether a hostname is an IMAP or SMTP server of a known provider, or a Google or Microsoft IMAP server. */
export function knownMailServer(host: string): boolean {
  const name = normalizeHost(host);
  return (
    mailProviders.some(({ imap, smtp }) => imap.host === name || smtp.host === name) ||
    signInProviders.some(({ imapHosts }) => imapHosts.includes(name))
  );
}

/** The sign-in provider for an address or IMAP server, when one would connect the mailbox better. */
export function addressSignInProvider(email: string, imapHost = ''): SignInProvider | undefined {
  const domain = emailDomain(email);
  const host = normalizeHost(imapHost);
  return signInProviders.find((provider) => provider.domains.includes(domain) || provider.imapHosts.includes(host));
}

/** The sign-in provider whose mail exchangers serve a domain. */
export function exchangerSignInProvider(exchanger: string): SignInProvider | undefined {
  const host = normalizeExchanger(exchanger);
  return signInProviders.find((provider) => provider.exchangers.some((suffix) => host.endsWith(`.${suffix}`)));
}
