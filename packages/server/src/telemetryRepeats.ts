import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** How long one count of a repeated failure lasts. */
export const REPEAT_WINDOW_MS = 60 * 60_000;
/** How many events for the same failed operation are sent in one window. */
export const REPEAT_LIMIT = 10;
/** A count that was never reported is dropped after this long. */
const STALE_MS = 30 * 24 * 60 * 60_000;
const MAX_TRACKED = 50;
const FILE = 'telemetry.repeats.json';

interface RepeatCount {
  /** When the window started. */
  start: number;
  sent: number;
  /** Events held back in this window, reported on the first event of the next one. */
  suppressed: number;
}

const SURFACES = ['cli', 'mcp', 'rest'];
const OPERATION = /^[a-zA-Z0-9_ /-]{1,100}$/;
const ERROR_CODE = /^[a-z0-9_]{1,64}$/;

/**
 * The name a failed operation is counted under: its interface, operation and error code. Each part is
 * a fixed word or matches a narrow pattern, so the file never holds anything a caller typed.
 */
export function repeatKey(surface: unknown, operation: unknown, errorCode: unknown): string {
  return [
    SURFACES.includes(String(surface)) ? String(surface) : 'unknown',
    typeof operation === 'string' && OPERATION.test(operation) ? operation : 'unknown',
    typeof errorCode === 'string' && ERROR_CODE.test(errorCode) ? errorCode : 'other',
  ].join(':');
}

function isCount(value: unknown): value is RepeatCount {
  if (!value || typeof value !== 'object') return false;
  const { start, sent, suppressed } = value as Record<string, unknown>;
  return [start, sent, suppressed].every((item) => typeof item === 'number' && Number.isFinite(item) && item >= 0);
}

function readCounts(file: string): Map<string, RepeatCount> {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map();
    return new Map(Object.entries(parsed).filter((entry): entry is [string, RepeatCount] => isCount(entry[1])));
  } catch {
    return new Map();
  }
}

function writeCounts(file: string, counts: Map<string, RepeatCount>, now: number): void {
  const kept = [...counts]
    // A finished window with nothing held back has nothing left to report.
    .filter(([, count]) => now - count.start < (count.suppressed > 0 ? STALE_MS : REPEAT_WINDOW_MS))
    // When there are too many, a count that still has failures to report outlasts one that doesn't.
    .sort((a, b) => Number(b[1].suppressed > 0) - Number(a[1].suppressed > 0) || b[1].start - a[1].start)
    .slice(0, MAX_TRACKED);
  const candidate = `${file}.${process.pid}.tmp`;
  writeFileSync(candidate, `${JSON.stringify(Object.fromEntries(kept))}\n`, { mode: 0o600 });
  renameSync(candidate, file);
}

/**
 * Decide whether to send the event for a failed operation. The first REPEAT_LIMIT events with the same
 * key in a window are sent. Later ones are counted in the data directory instead, because a script that
 * retries a failing command starts a new process each time. The first event after the window carries
 * the count as `suppressed`. A count that can't be read or saved never holds an event back. The file
 * has no lock, so two processes that fail at the same moment can lose one of their counts.
 */
export function admitFailedOperation(
  dataDir: string,
  key: string,
  now: number = Date.now(),
): { send: boolean; suppressed: number } {
  try {
    const file = path.join(dataDir, FILE);
    const counts = readCounts(file);
    const current = counts.get(key);
    // A clock that moved backwards starts a new window too.
    const open = current !== undefined && now >= current.start && now - current.start < REPEAT_WINDOW_MS;
    if (open && current.sent >= REPEAT_LIMIT) {
      counts.set(key, { ...current, suppressed: current.suppressed + 1 });
      writeCounts(file, counts, now);
      return { send: false, suppressed: 0 };
    }
    const suppressed = open ? 0 : (current?.suppressed ?? 0);
    counts.set(key, open ? { ...current, sent: current.sent + 1 } : { start: now, sent: 1, suppressed: 0 });
    writeCounts(file, counts, now);
    return { send: true, suppressed };
  } catch {
    return { send: true, suppressed: 0 };
  }
}
