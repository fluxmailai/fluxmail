import { describe, expect, it } from 'vitest';
import { toImapSearches } from '../src/query.js';

describe('toImapSearches', () => {
  it('maps structured filters', () => {
    expect(
      toImapSearches(
        { text: 'report', from: 'ann@example.com', read: false, starred: true, after: '2026-01-01' },
        false,
      ),
    ).toEqual([expect.objectContaining({ text: 'report', from: 'ann@example.com', seen: false, flagged: true })]);
  });

  it('builds one IMAP search per literal full-text term', () => {
    expect(toImapSearches({ text: 'quarterly report', read: false }, false)).toEqual([
      expect.objectContaining({ text: 'quarterly', seen: false }),
      expect.objectContaining({ text: 'report', seen: false }),
    ]);
  });

  it('only permits raw queries on Gmail IMAP', () => {
    expect(() => toImapSearches({ rawProviderQuery: 'has:attachment' }, false)).toThrow(/Gmail raw search/);
    expect(toImapSearches({ rawProviderQuery: 'has:attachment' }, true)).toEqual([
      expect.objectContaining({ gmraw: 'has:attachment' }),
    ]);
  });

  it('maps both values of tri-state flags', () => {
    expect(toImapSearches({ read: true, starred: false }, false)).toEqual([
      expect.objectContaining({ seen: true, flagged: false }),
    ]);
    expect(toImapSearches({}, false)[0]).not.toHaveProperty('seen');
  });

  it('searches the dates first when asked', () => {
    const since = new Date('2026-01-31T00:00:00.000Z');
    expect(
      toImapSearches({ from: 'ann@example.com', text: 'a b', after: '2026-02-01' }, false, { datesFirst: true }),
    ).toEqual([
      { all: true, since },
      { all: true, from: 'ann@example.com', since, text: 'a' },
      { all: true, from: 'ann@example.com', since, text: 'b' },
    ]);
    expect(toImapSearches({ after: '2026-02-01' }, false, { datesFirst: true })).toEqual([{ all: true, since }]);
    expect(toImapSearches({ from: 'ann@example.com' }, false, { datesFirst: true })).toEqual([
      { all: true, from: 'ann@example.com' },
    ]);
  });

  it('rejects invalid dates', () => {
    expect(() => toImapSearches({ after: 'yesterday' }, false)).toThrow(/YYYY-MM-DD/);
  });
});
