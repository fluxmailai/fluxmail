import { EmailError, isEmailError } from '@fluxmail/core';
import {
  addressSignInProvider,
  emailMailProvider,
  hostMailProvider,
  mailProviders,
  type MailProvider,
  type SignInProvider,
} from '@fluxmail/core/mail-providers';

/** The known provider for a name given in place of gmail, outlook or imap, such as "icloud". */
export function imapProviderForName(name: string): MailProvider | undefined {
  const value = name.trim().toLowerCase();
  return mailProviders.find((provider) => provider.id === value);
}

/** What people call a sign-in provider's mailboxes. */
export const signInMailboxName = (provider: SignInProvider): string => (provider.id === 'gmail' ? 'Gmail' : 'Outlook');

function imapSetupAuthHint(email: string, imapHost: string, phase: string | undefined): string {
  if (phase === 'smtp') {
    return 'The IMAP server accepted the login, but the SMTP server rejected it. Check the SMTP username and password.';
  }
  const signIn = addressSignInProvider(email, imapHost);
  if (signIn) {
    return `${signInMailboxName(signIn)} mailboxes connect through ${signIn.name} sign-in. Add this mailbox with the ${signIn.id} provider instead of imap.`;
  }
  const known = hostMailProvider(imapHost) ?? emailMailProvider(email);
  if (known?.accountPasswordHelp) {
    return `${known.name} requires ${known.password}. ${known.accountPasswordHelp} See ${known.help}.`;
  }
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
