import { describe, expect, it } from 'vitest';
import {
  addressSignInProvider,
  defaultSaveSent,
  emailDomain,
  emailMailProvider,
  exchangerMailProvider,
  exchangerSignInProvider,
  hostMailProvider,
  knownMailServer,
  mailProviderIds,
  mailProviders,
  savesSentMail,
  smtpHostMailProvider,
} from '../src/mailProviders.js';

describe('known mail providers', () => {
  it('lists every provider id once', () => {
    expect(mailProviders.map(({ id }) => id)).toEqual([...mailProviderIds]);
  });

  it('finds providers by address, IMAP server and SMTP server', () => {
    expect(emailDomain(' Me@ICLOUD.com ')).toBe('icloud.com');
    expect(emailDomain('no-domain')).toBe('');
    expect(emailMailProvider('Me@ICLOUD.com')?.id).toBe('icloud');
    expect(emailMailProvider('me@yahoo.com.au')?.id).toBe('yahoo');
    expect(emailMailProvider('me@sky.com')).toMatchObject({
      id: 'sky',
      imap: { host: 'imap.tools.sky.com', port: 993 },
      smtp: { host: 'smtp.tools.sky.com', port: 465 },
    });
    expect(emailMailProvider('me@example.com')).toBeUndefined();
    expect(hostMailProvider(' IMAP.fastmail.com ')?.id).toBe('fastmail');
    expect(smtpHostMailProvider(' SMTP.aol.com ')?.id).toBe('aol');
    expect(smtpHostMailProvider('smtp.aol.com.')).toBeUndefined();
    expect(emailMailProvider(' me@yahoo.com ')).toBeUndefined();
    expect(smtpHostMailProvider('imap.aol.com')).toBeUndefined();
  });

  it('matches custom domains by their mail exchangers', () => {
    expect(exchangerMailProvider('mx01.mail.icloud.com.')?.id).toBe('icloud');
    expect(exchangerMailProvider('in1-smtp.messagingengine.com')?.id).toBe('fastmail');
    expect(exchangerMailProvider('mail.icloud.com')).toBeUndefined();
    expect(exchangerSignInProvider('aspmx.l.google.com')?.id).toBe('gmail');
    expect(exchangerSignInProvider('contoso-com.mail.protection.outlook.com')?.id).toBe('outlook');
  });

  it('suggests Google or Microsoft sign-in by address or IMAP server', () => {
    expect(addressSignInProvider('me@hotmail.com')).toMatchObject({ id: 'outlook', name: 'Microsoft' });
    expect(addressSignInProvider('me@example.com', 'IMAP.gmail.com')).toMatchObject({ id: 'gmail', name: 'Google' });
    expect(addressSignInProvider('me@example.com', 'imap.example.com')).toBeUndefined();
  });

  it('recognizes known servers', () => {
    expect(knownMailServer('smtp.mail.me.com')).toBe(true);
    expect(knownMailServer('outlook.office365.com')).toBe(true);
    expect(knownMailServer('imap.example.com')).toBe(false);
  });

  it('leaves saving sent mail to providers that file their own copy', () => {
    expect(savesSentMail(emailMailProvider('me@yahoo.com'))).toBe(true);
    expect(savesSentMail(emailMailProvider('me@icloud.com'))).toBe(false);
    expect(savesSentMail(undefined)).toBe(false);
    expect(defaultSaveSent('SMTP.mail.yahoo.com')).toBe(false);
    expect(defaultSaveSent('smtp.aol.com')).toBe(false);
    expect(defaultSaveSent('smtp.mail.me.com')).toBe(true);
    expect(defaultSaveSent('smtp.relay.example')).toBe(true);
  });
});
