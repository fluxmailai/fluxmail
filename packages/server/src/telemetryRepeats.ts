import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** How long one count of a repeated failure lasts. */
export const REPEAT_WINDOW_MS = 60 * 60_000;
/** How many events for the same failed operation are sent in one window. */
export const REPEAT_LIMIT = 10;
/** A count that was never reported is dropped after this long. */
export const STALE_MS = 30 * 24 * 60 * 60_000;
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

/**
 * Whether a count has nothing left to do: a finished window with nothing held back, or any count past
 * STALE_MS. A count that starts more than a window in the future was recorded while the clock ran ahead,
 * so its age is unknown and it expires too. A smaller step back, such as a clock sync, keeps the window.
 */
function expired(count: RepeatCount, now: number): boolean {
  return (
    count.start - now > REPEAT_WINDOW_MS || now - count.start >= (count.suppressed > 0 ? STALE_MS : REPEAT_WINDOW_MS)
  );
}

function parseCounts(text: string): Map<string, RepeatCount> {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map();
    return new Map(Object.entries(parsed).filter((entry): entry is [string, RepeatCount] => isCount(entry[1])));
  } catch {
    return new Map();
  }
}

function readStoredCounts(file: string): Map<string, RepeatCount> {
  try {
    return parseCounts(readFileSync(file, 'utf8'));
  } catch {
    return new Map();
  }
}

function unexpired(counts: Map<string, RepeatCount>, now: number): Map<string, RepeatCount> {
  return new Map([...counts].filter(([, count]) => !expired(count, now)));
}

function writeCounts(file: string, counts: Map<string, RepeatCount>): void {
  const kept = [...counts]
    // When there are too many, a count that still has failures to report outlasts one that doesn't.
    .sort((a, b) => Number(b[1].suppressed > 0) - Number(a[1].suppressed > 0) || b[1].start - a[1].start)
    .slice(0, MAX_TRACKED);
  const candidate = `${file}.${process.pid}.tmp`;
  writeFileSync(candidate, `${JSON.stringify(Object.fromEntries(kept))}\n`, { mode: 0o600 });
  renameSync(candidate, file);
}

/**
 * Drop counts past STALE_MS and windows that ended with nothing held back, so a count is deleted even when
 * its failure never happens again. Removes the file when nothing is left, and never creates it.
 */
export function pruneFailedOperationCounts(dataDir: string, now: number = Date.now()): void {
  try {
    const file = path.join(dataDir, FILE);
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return;
    }
    const stored = parseCounts(text);
    const current = unexpired(stored, now);
    if (current.size > 0 && current.size === stored.size) return;
    // Another process may have saved a count since the read. Leave the file for the next prune.
    if (readFileSync(file, 'utf8') !== text) return;
    if (current.size === 0) rmSync(file, { force: true });
    else writeCounts(file, current);
  } catch {
    // A count that can't be pruned is tried again later.
  }
}

/** Delete every held-back count, for when telemetry is turned off. */
export function removeFailedOperationCounts(dataDir: string): void {
  try {
    rmSync(path.join(dataDir, FILE), { force: true });
  } catch {
    // Pruning removes it later.
  }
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
    // A count past STALE_MS reads as missing, so it is never sent.
    const counts = unexpired(readStoredCounts(file), now);
    const current = counts.get(key);
    // A window from a clock that ran far ahead was dropped above. A small step back stays in the window.
    const open = current !== undefined && now - current.start < REPEAT_WINDOW_MS;
    if (open && current.sent >= REPEAT_LIMIT) {
      counts.set(key, { ...current, suppressed: current.suppressed + 1 });
      writeCounts(file, counts);
      return { send: false, suppressed: 0 };
    }
    const suppressed = open ? 0 : (current?.suppressed ?? 0);
    counts.set(key, open ? { ...current, sent: current.sent + 1 } : { start: now, sent: 1, suppressed: 0 });
    writeCounts(file, counts);
    return { send: true, suppressed };
  } catch {
    return { send: true, suppressed: 0 };
  }
}
