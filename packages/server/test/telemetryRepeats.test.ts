import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { admitFailedOperation, REPEAT_LIMIT, REPEAT_WINDOW_MS, repeatKey } from '../src/telemetryRepeats.js';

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
});
