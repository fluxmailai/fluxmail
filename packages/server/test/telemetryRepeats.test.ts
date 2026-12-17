import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  admitFailedOperation,
  pruneFailedOperationCounts,
  removeFailedOperationCounts,
  REPEAT_LIMIT,
  REPEAT_WINDOW_MS,
  repeatKey,
  STALE_MS,
} from '../src/telemetryRepeats.js';

const DAY_MS = 24 * 60 * 60_000;

function dataDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'fluxmail-repeats-'));
}

describe('repeated failure counts', () => {
  it('sends the first failures in a window, then counts the rest and reports them once the window ends', () => {
    const dir = dataDir();
    const key = repeatKey('cli', 'emails send', 'uncertain');
    const start = 1_800_000_000_000;

    for (let index = 0; index < REPEAT_LIMIT; index++) {
      expect(admitFailedOperation(dir, key, start + index)).toEqual({ send: true, suppressed: 0 });
    }
    for (let index = 0; index < 250; index++) {
      expect(admitFailedOperation(dir, key, start + 1_000 + index)).toEqual({ send: false, suppressed: 0 });
    }
    // Another process, a day later, reads the count the earlier ones left.
    expect(admitFailedOperation(dir, key, start + 24 * REPEAT_WINDOW_MS)).toEqual({ send: true, suppressed: 250 });
    expect(admitFailedOperation(dir, key, start + 24 * REPEAT_WINDOW_MS + 1)).toEqual({ send: true, suppressed: 0 });
  });

  it('counts each interface, operation and error code on its own', () => {
    const dir = dataDir();
    const now = 1_800_000_000_000;
    for (let index = 0; index <= REPEAT_LIMIT; index++) admitFailedOperation(dir, 'cli:emails send:uncertain', now);

    expect(admitFailedOperation(dir, 'cli:emails send:uncertain', now).send).toBe(false);
    expect(admitFailedOperation(dir, 'cli:emails send:not_found', now).send).toBe(true);
    expect(admitFailedOperation(dir, 'mcp:send_email:uncertain', now).send).toBe(true);
  });

  it('keeps a count that still has failures to report when many other operations fail', () => {
    const dir = dataDir();
    const key = repeatKey('mcp', 'list_emails', 'provider_unavailable');
    const start = 1_800_000_000_000;
    for (let index = 0; index < REPEAT_LIMIT + 5; index++) admitFailedOperation(dir, key, start);
    for (let index = 0; index < 80; index++) {
      admitFailedOperation(dir, repeatKey('mcp', `tool_${index}`, 'not_found'), start + 1_000 + index);
    }

    expect(admitFailedOperation(dir, key, start + 2 * REPEAT_WINDOW_MS)).toEqual({ send: true, suppressed: 5 });
  });

  it('keeps only fixed words and narrow patterns in the key and the file', () => {
    const dir = dataDir();
    const key = repeatKey('email', 'send to private@example.com?token=secret', 'Mailbox "Private" is gone');
    expect(key).toBe('unknown:unknown:other');
    expect(repeatKey('rest', 'listMessages', 'invalid_request')).toBe('rest:listMessages:invalid_request');
    expect(repeatKey('mcp', 'server/discover', 'invalid_request')).toBe('mcp:server/discover:invalid_request');

    admitFailedOperation(dir, key, 1_800_000_000_000);
    const stored = readFileSync(path.join(dir, 'telemetry.repeats.json'), 'utf8');
    expect(JSON.parse(stored)).toEqual({
      'unknown:unknown:other': { start: 1_800_000_000_000, sent: 1, suppressed: 0 },
    });
    expect(stored).not.toMatch(/private@example|secret|Private/);
  });

  it('forgets finished windows that held nothing back and keeps the file small', () => {
    const dir = dataDir();
    const start = 1_800_000_000_000;
    for (let index = 0; index < 80; index++) admitFailedOperation(dir, `mcp:tool_${index}:not_found`, start + index);
    expect(Object.keys(JSON.parse(readFileSync(path.join(dir, 'telemetry.repeats.json'), 'utf8')))).toHaveLength(50);

    admitFailedOperation(dir, 'mcp:list_emails:not_found', start + 2 * REPEAT_WINDOW_MS);
    expect(JSON.parse(readFileSync(path.join(dir, 'telemetry.repeats.json'), 'utf8'))).toEqual({
      'mcp:list_emails:not_found': { start: start + 2 * REPEAT_WINDOW_MS, sent: 1, suppressed: 0 },
    });
  });

  it('sends the event when the count cannot be read or saved', () => {
    const dir = dataDir();
    writeFileSync(path.join(dir, 'telemetry.repeats.json'), '{ not json');
    expect(admitFailedOperation(dir, 'cli:emails send:uncertain', 1)).toEqual({ send: true, suppressed: 0 });

    const missing = path.join(dir, 'missing', 'directory');
    for (let index = 0; index < REPEAT_LIMIT + 5; index++) {
      expect(admitFailedOperation(missing, 'cli:emails send:uncertain', 1)).toEqual({ send: true, suppressed: 0 });
    }
  });

  it('drops a count that was never reported after 30 days instead of sending it', () => {
    const dir = dataDir();
    const key = repeatKey('cli', 'emails send', 'uncertain');
    const start = 1_800_000_000_000;
    for (let index = 0; index < REPEAT_LIMIT + 7; index++) admitFailedOperation(dir, key, start);

    expect(admitFailedOperation(dir, key, start + 31 * DAY_MS)).toEqual({ send: true, suppressed: 0 });

    // Just inside 30 days, the count is still reported.
    const other = repeatKey('mcp', 'send_email', 'uncertain');
    for (let index = 0; index < REPEAT_LIMIT + 3; index++) admitFailedOperation(dir, other, start);
    expect(admitFailedOperation(dir, other, start + STALE_MS - 1)).toEqual({ send: true, suppressed: 3 });
  });

  it('drops a count recorded while the clock ran ahead, because its age is unknown', () => {
    const dir = dataDir();
    const key = repeatKey('cli', 'emails send', 'uncertain');
    const ahead = 1_800_000_000_000 + 40 * DAY_MS;
    for (let index = 0; index < REPEAT_LIMIT + 5; index++) admitFailedOperation(dir, key, ahead);

    // The clock is corrected and the failure comes back 35 days after it was counted.
    const now = 1_800_000_000_000 + 35 * DAY_MS;
    expect(admitFailedOperation(dir, key, now)).toEqual({ send: true, suppressed: 0 });
    expect(JSON.parse(readFileSync(path.join(dir, 'telemetry.repeats.json'), 'utf8'))).toEqual({
      [key]: { start: now, sent: 1, suppressed: 0 },
    });

    // Pruning drops a count from the future as well.
    const file = path.join(dir, 'telemetry.repeats.json');
    writeFileSync(file, JSON.stringify({ [key]: { start: ahead, sent: REPEAT_LIMIT, suppressed: 5 } }));
    pruneFailedOperationCounts(dir, now);
    expect(existsSync(file)).toBe(false);
  });

  it('keeps the window and its held-back count when the clock steps back a little', () => {
    const dir = dataDir();
    const key = repeatKey('cli', 'emails send', 'uncertain');
    const start = 1_800_000_000_000;
    for (let index = 0; index < REPEAT_LIMIT + 2; index++) admitFailedOperation(dir, key, start);

    // A clock sync moves time back two seconds.
    pruneFailedOperationCounts(dir, start - 2_000);
    expect(admitFailedOperation(dir, key, start - 2_000)).toEqual({ send: false, suppressed: 0 });
    expect(admitFailedOperation(dir, key, start + REPEAT_WINDOW_MS)).toEqual({ send: true, suppressed: 3 });
  });

  it('prunes counts past 30 days and finished windows without a new failure', () => {
    const dir = dataDir();
    const file = path.join(dir, 'telemetry.repeats.json');
    const start = 1_800_000_000_000;
    const stale = repeatKey('cli', 'emails send', 'uncertain');
    const fresh = repeatKey('mcp', 'list_emails', 'provider_unavailable');
    for (let index = 0; index < REPEAT_LIMIT + 4; index++) admitFailedOperation(dir, stale, start);
    for (let index = 0; index < REPEAT_LIMIT + 2; index++) admitFailedOperation(dir, fresh, start + 20 * DAY_MS);
    admitFailedOperation(dir, repeatKey('rest', 'listMessages', 'not_found'), start + 20 * DAY_MS);

    pruneFailedOperationCounts(dir, start + 31 * DAY_MS);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      [fresh]: { start: start + 20 * DAY_MS, sent: REPEAT_LIMIT, suppressed: 2 },
    });

    pruneFailedOperationCounts(dir, start + 20 * DAY_MS + STALE_MS);
    expect(existsSync(file)).toBe(false);
  });

  it('leaves counts in use alone and never creates the file when pruning', () => {
    const dir = dataDir();
    const file = path.join(dir, 'telemetry.repeats.json');
    pruneFailedOperationCounts(dir, 1_800_000_000_000);
    expect(existsSync(file)).toBe(false);

    admitFailedOperation(dir, 'cli:emails send:uncertain', 1_800_000_000_000);
    const before = readFileSync(file, 'utf8');
    pruneFailedOperationCounts(dir, 1_800_000_000_000 + 1_000);
    expect(readFileSync(file, 'utf8')).toBe(before);

    pruneFailedOperationCounts(path.join(dir, 'missing'), 1_800_000_000_000);
  });

  it('removes every count when telemetry is turned off', () => {
    const dir = dataDir();
    for (let index = 0; index < REPEAT_LIMIT + 2; index++) admitFailedOperation(dir, 'cli:emails send:uncertain', 1);
    removeFailedOperationCounts(dir);
    expect(existsSync(path.join(dir, 'telemetry.repeats.json'))).toBe(false);
    removeFailedOperationCounts(dir);
  });
});
