import { describe, expect, it } from 'vitest';
import { EmailError } from '@fluxmail/core';
import {
  explainImapSetupError,
  imapProviderForEmail,
  imapProviderForHost,
  imapProviderForName,
  signInProviderFor,
} from '../src/accounts/mailProviders.js';

const rejected = () =>
  new EmailError(
    'auth_expired',
    'IMAP/SMTP authentication failed: Command failed (NO: Invalid credentials)',
    undefined,
    {
      provider: 'imap',
      phase: 'connect',
    },
  );

describe('known mail providers', () => {
  it('finds providers by address, IMAP server and name', () => {
    expect(imapProviderForEmail('Me@ICLOUD.com')?.id).toBe('icloud');
    expect(imapProviderForEmail('me@yahoo.com.au')?.id).toBe('yahoo');
    expect(imapProviderForEmail('me@example.com')).toBeUndefined();
    expect(imapProviderForHost(' IMAP.fastmail.com ')?.id).toBe('fastmail');
    expect(imapProviderForName('AOL')?.id).toBe('aol');
    expect(imapProviderForName('gmail')).toBeUndefined();
    expect(signInProviderFor('me@hotmail.com')?.provider).toBe('outlook');
    expect(signInProviderFor('me@example.com', 'imap.gmail.com')?.provider).toBe('gmail');
    expect(signInProviderFor('me@example.com', 'imap.example.com')).toBeUndefined();
  });
});

describe('IMAP setup login errors', () => {
  it('names the app password a known provider requires', () => {
    const error = explainImapSetupError(rejected(), 'me@icloud.com', 'imap.mail.me.com') as EmailError;

    expect(error).toBeInstanceOf(EmailError);
    expect(error.code).toBe('auth_expired');
    expect(error.failure).toEqual({ provider: 'imap', phase: 'connect' });
    expect(error.message).toBe(
      'IMAP/SMTP authentication failed: Command failed (NO: Invalid credentials). ' +
        'iCloud Mail requires an app-specific password instead of your regular password. ' +
        'See https://support.apple.com/en-us/102654 to create one.',
    );
  });

  it('suggests Google or Microsoft sign-in for their mailboxes', () => {
    const error = explainImapSetupError(rejected(), 'me@example.com', 'outlook.office365.com') as EmailError;

    expect(error.message).toContain(
      'Outlook mailboxes connect through Microsoft sign-in. Add this mailbox with the outlook provider instead of imap.',
    );
  });

  it('gives general advice for other servers and points to SMTP when only SMTP refused', () => {
    expect((explainImapSetupError(rejected(), 'me@example.com', 'imap.example.com') as EmailError).message).toContain(
      'Check the username and password. If your provider uses app passwords, use one instead of your regular password.',
    );

    const smtp = new EmailError('auth_expired', 'IMAP/SMTP authentication failed: Invalid login', undefined, {
      provider: 'imap',
      phase: 'smtp',
    });
    expect((explainImapSetupError(smtp, 'me@icloud.com', 'imap.mail.me.com') as EmailError).message).toBe(
      'IMAP/SMTP authentication failed: Invalid login. ' +
        'The IMAP server accepted the login, but the SMTP server rejected it. Check the SMTP username and password.',
    );
  });

  it('leaves other errors unchanged', () => {
    const unavailable = new EmailError('provider_unavailable', 'The IMAP and SMTP connection test timed out.');
    const plain = new Error('boom');

    expect(explainImapSetupError(unavailable, 'me@icloud.com', 'imap.mail.me.com')).toBe(unavailable);
    expect(explainImapSetupError(plain, 'me@icloud.com', 'imap.mail.me.com')).toBe(plain);
  });
});
