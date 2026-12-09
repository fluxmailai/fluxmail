import { describe, expect, it } from 'vitest';
import { ADDRESS_FORMAT_HINT, formatAddressArgument, parseAddressList, parseSingleAddress } from '../src/index.js';

describe('ADDRESS_FORMAT_HINT', () => {
  it('gives examples that parseSingleAddress accepts', () => {
    expect(ADDRESS_FORMAT_HINT).toContain('"Smith, Ann" <ann@example.com>');
    expect(parseSingleAddress('ann@example.com')).toEqual({ email: 'ann@example.com' });
    expect(parseSingleAddress('Ann Smith <ann@example.com>')).toEqual({ name: 'Ann Smith', email: 'ann@example.com' });
    expect(parseSingleAddress('"Smith, Ann" <ann@example.com>')).toEqual({
      name: 'Smith, Ann',
      email: 'ann@example.com',
    });
    expect(parseSingleAddress('Smith, Ann <ann@example.com>')).toBeNull();
  });
});

describe('parseAddressList', () => {
  it('parses a mixed list', () => {
    expect(parseAddressList('Ann Smith <ann@example.com>, bob@example.com')).toEqual([
      { name: 'Ann Smith', email: 'ann@example.com' },
      { email: 'bob@example.com' },
    ]);
  });

  it('handles commas inside quoted names', () => {
    expect(parseAddressList('"Smith, Ann" <ann@example.com>, bob@example.com')).toEqual([
      { name: 'Smith, Ann', email: 'ann@example.com' },
      { email: 'bob@example.com' },
    ]);
  });

  it('keeps reading real-world header forms', () => {
    expect(parseAddressList('ann@example.com (Ann Smith)')).toEqual([{ email: 'ann@example.com' }]);
    expect(parseAddressList('Ann<ann@example.com>')).toEqual([{ name: 'Ann', email: 'ann@example.com' }]);
    expect(parseAddressList('"Ann \\"A\\" Smith" <ann@example.com>')).toEqual([
      { name: 'Ann "A" Smith', email: 'ann@example.com' },
    ]);
    expect(parseAddressList('"Smith \\"Jr, A\\"" <a@example.com>, b@example.org')).toEqual([
      { name: 'Smith "Jr, A"', email: 'a@example.com' },
      { email: 'b@example.org' },
    ]);
    expect(parseAddressList('bob@example.com <bob@example.com>')).toEqual([
      { name: 'bob@example.com', email: 'bob@example.com' },
    ]);
    expect(parseAddressList('Team: a@example.com, b@example.org;')).toEqual([
      { email: 'a@example.com' },
      { email: 'b@example.org' },
    ]);
    expect(parseAddressList('<ann@example.com>')).toEqual([{ email: 'ann@example.com' }]);
    expect(parseAddressList('undisclosed-recipients:;')).toEqual([]);
  });

  it('returns empty for undefined/empty', () => {
    expect(parseAddressList(undefined)).toEqual([]);
    expect(parseAddressList('')).toEqual([]);
  });
});

describe('parseSingleAddress', () => {
  it('parses angle form', () => {
    expect(parseSingleAddress('Ann <ann@example.com>')).toEqual({ name: 'Ann', email: 'ann@example.com' });
  });
  it('parses bare address', () => {
    expect(parseSingleAddress('ann@example.com')).toEqual({ email: 'ann@example.com' });
  });
  it('rejects garbage', () => {
    expect(parseSingleAddress('not an address')).toBeNull();
  });
  it('rejects malformed angle addresses', () => {
    expect(parseSingleAddress('Ann <not-an-email>')).toBeNull();
    expect(parseSingleAddress('Ann <a@b@example.com>')).toBeNull();
  });
  it('does not salvage a suffix from a malformed bare address', () => {
    expect(parseSingleAddress('a@b@example.com')).toBeNull();
  });
  it('accepts a bare address only when it is the whole input', () => {
    expect(parseSingleAddress('  ann@example.com  ')).toEqual({ email: 'ann@example.com' });
    expect(parseSingleAddress('billing/team@example.com')).toEqual({ email: 'billing/team@example.com' });
    expect(parseSingleAddress('billing team@example.com')).toBeNull();
    expect(parseSingleAddress('Ann ann@example.com')).toBeNull();
    expect(parseSingleAddress('ann@example.com;')).toBeNull();
    expect(parseSingleAddress('ann@example.com (Ann)')).toBeNull();
    expect(parseSingleAddress('ann@example.com, bob@example.com')).toBeNull();
    expect(parseSingleAddress('To:ann@example.com')).toBeNull();
    expect(parseSingleAddress('ann@example.com(Ann)')).toBeNull();
  });
  it('accepts a quoted local part', () => {
    expect(parseSingleAddress('"john.doe"@example.com')).toEqual({ email: '"john.doe"@example.com' });
    expect(parseSingleAddress('"a:b"@example.com')).toEqual({ email: '"a:b"@example.com' });
    expect(parseSingleAddress('Ann <"a(b)"@example.com>')).toEqual({ name: 'Ann', email: '"a(b)"@example.com' });
    expect(parseSingleAddress('Ann <"john.doe"@example.com>')).toEqual({
      name: 'Ann',
      email: '"john.doe"@example.com',
    });
  });
  it('rejects a second address hidden in an unquoted name', () => {
    expect(parseSingleAddress('bob@example.com, Ann <ann@example.com>')).toBeNull();
    expect(parseSingleAddress('Team: bob@example.com; Ann <ann@example.com>')).toBeNull();
    expect(parseSingleAddress('bob@example.com Ann <ann@example.com>')).toBeNull();
    expect(parseSingleAddress('Smith, Ann <ann@example.com>')).toBeNull();
    expect(parseSingleAddress('"bob@example.com, Ann" <ann@example.com>')).toEqual({
      name: 'bob@example.com, Ann',
      email: 'ann@example.com',
    });
    expect(parseSingleAddress('ann@example.com <ann@example.com>')).toEqual({
      name: 'ann@example.com',
      email: 'ann@example.com',
    });
  });
  it('rejects unbalanced angle brackets', () => {
    expect(parseSingleAddress('billing team <billing/team@example.com')).toBeNull();
    expect(parseSingleAddress('billing team billing/team@example.com>')).toBeNull();
    expect(parseSingleAddress('ann@example.com>')).toBeNull();
    expect(parseSingleAddress('<ann@example.com')).toBeNull();
    expect(parseSingleAddress('Ann <ann@example.com>>')).toBeNull();
    expect(parseSingleAddress('Ann <<ann@example.com>')).toBeNull();
    expect(parseSingleAddress('Ann <ann@example.com> <bob@example.com>')).toBeNull();
    expect(parseSingleAddress('Ann <ann@example.com> extra')).toBeNull();
    expect(parseSingleAddress('Ann <ann@example.com>;')).toBeNull();
  });
  it('accepts the named forms a person writes', () => {
    expect(parseSingleAddress('<ann@example.com>')).toEqual({ email: 'ann@example.com' });
    expect(parseSingleAddress('Ann<ann@example.com>')).toEqual({ name: 'Ann', email: 'ann@example.com' });
    expect(parseSingleAddress('Billing Team <billing/team@example.com>')).toEqual({
      name: 'Billing Team',
      email: 'billing/team@example.com',
    });
    expect(parseSingleAddress('"Smith, Ann" <ann@example.com>')).toEqual({
      name: 'Smith, Ann',
      email: 'ann@example.com',
    });
    expect(parseSingleAddress('"Ann \\"A\\" Smith" <ann@example.com>')).toEqual({
      name: 'Ann "A" Smith',
      email: 'ann@example.com',
    });
    expect(parseSingleAddress('"Billing <Team>" <billing@example.com>')).toEqual({
      name: 'Billing <Team>',
      email: 'billing@example.com',
    });
    expect(parseSingleAddress('"" <ann@example.com>')).toEqual({ email: 'ann@example.com' });
  });
  it('rejects unbalanced quotes and line breaks', () => {
    expect(parseSingleAddress('"Ann <ann@example.com>')).toBeNull();
    expect(parseSingleAddress('Ann" <ann@example.com>')).toBeNull();
    expect(parseSingleAddress('"Ann" ann@example.com')).toBeNull();
    expect(parseSingleAddress('Ann\r\nBcc: x <ann@example.com>')).toBeNull();
    expect(parseSingleAddress('')).toBeNull();
    expect(parseSingleAddress('   ')).toBeNull();
  });
});

describe('formatAddressArgument', () => {
  it('writes an address that parses back to the same address', () => {
    const names = [
      'Ann Example',
      'Smith, Ann',
      'Ann "A" Lee',
      'Bob \\',
      'Billing <Team>',
      'ann@example.com',
      ' Padded ',
    ];
    for (const name of names) {
      const address = { name, email: 'ann@example.com' };
      expect(parseSingleAddress(formatAddressArgument(address)), name).toEqual({
        name: name.trim(),
        email: address.email,
      });
    }
    expect(formatAddressArgument({ name: 'Ann Example', email: 'ann@example.com' })).toBe(
      'Ann Example <ann@example.com>',
    );
    expect(formatAddressArgument({ name: 'Smith, Ann', email: 'ann@example.com' })).toBe(
      '"Smith, Ann" <ann@example.com>',
    );
    expect(formatAddressArgument({ email: 'ann@example.com' })).toBe('ann@example.com');
  });
});
