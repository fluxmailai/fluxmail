import type { MailboxObject } from 'imapflow';

/**
 * Reading a folder's arrival dates takes a round trip, and a search of every folder reads them in each one. On a
 * distant server that is half the time of a search with dates, though most folders are archives that get no new mail.
 *
 * A folder gives every message it gains a higher UID than any before, and a message's arrival date never changes. So
 * while a folder's UIDVALIDITY and UIDNEXT are the same, no message in it arrived later than the newest one did when
 * they were all read, and a search for later mail needs nothing but the SELECT that tells they are the same.
 */
interface FolderDates {
  uidValidity: string;
  uidNext: number;
  /** Has to match too, in case a server is late to raise UIDNEXT for a message it already counts. */
  exists: number;
  newest: number;
  readAt: number;
}

/** Kept for the process, since a provider and its connections may serve only one call. The oldest read comes first. */
const known = new Map<string, FolderDates>();
const MAX_FOLDERS = 20_000;
/** Larger folders aren't kept, since counting their messages takes memory for each one. */
const MAX_MESSAGES = 50_000;
/** How long a read counts, so an answer from a server that breaks the rules above doesn't stay wrong for good. */
const FOLDER_DATES_MS = 24 * 60 * 60 * 1_000;

/** What SELECT said of a folder, from the moment it was opened. */
export interface OpenedFolder {
  key: string;
  uidValidity: string;
  uidNext: number;
  exists: number;
}

/**
 * The folder as SELECT described it, or undefined when that isn't enough to tell whether it gained mail. mailbox must
 * come from a SELECT just now: an open connection hears of new mail but not of its UIDs.
 */
export function openedFolder(
  account: { accountId: string; host: string; user: string },
  path: string,
  uidValidity: string,
  mailbox: MailboxObject | undefined,
): OpenedFolder | undefined {
  if (!mailbox || typeof mailbox.uidNext !== 'number') return undefined;
  if (!mailbox.exists || mailbox.exists > MAX_MESSAGES) return undefined;
  const key = JSON.stringify([account.accountId, account.host, account.user, path]);
  return { key, uidValidity, uidNext: mailbox.uidNext, exists: mailbox.exists };
}

/** Whether every message in the folder is known to have arrived before since. */
export function arrivedBefore(folder: OpenedFolder, since: Date): boolean {
  const dates = known.get(folder.key);
  return (
    dates !== undefined &&
    dates.uidValidity === folder.uidValidity &&
    dates.uidNext === folder.uidNext &&
    dates.exists === folder.exists &&
    Date.now() - dates.readAt < FOLDER_DATES_MS &&
    dates.newest < since.getTime()
  );
}

/** Collects the arrival dates that one search reads from an open folder, and keeps the newest if it read them all. */
export class FolderDatesReader {
  private readonly uids = new Set<number>();
  private newest = -Infinity;
  private highestUid = 0;

  constructor(private readonly folder: OpenedFolder) {}

  /** A message the server sent, with its arrival date, or NaN when the reply had none that can be read. */
  add(uid: number, arrived: number): void {
    if (Number.isNaN(arrived)) return;
    this.uids.add(uid);
    this.newest = Math.max(this.newest, arrived);
    this.highestUid = Math.max(this.highestUid, uid);
  }

  /**
   * Keeps what was read, unless a message is missing from it. imapflow leaves out a reply it can't parse, so only the
   * count shows that one is missing. A UID that UIDNEXT should be above means that mail arrived meanwhile, or that the
   * server gets UIDNEXT wrong and it can't tell whether the folder gained mail.
   */
  finish(): void {
    const { key, uidValidity, uidNext, exists } = this.folder;
    if (this.uids.size !== exists) return;
    known.delete(key);
    if (this.highestUid < uidNext)
      known.set(key, { uidValidity, uidNext, exists, newest: this.newest, readAt: Date.now() });
    for (const [oldest, { readAt }] of known) {
      if (known.size <= MAX_FOLDERS && Date.now() - readAt < FOLDER_DATES_MS) break;
      known.delete(oldest);
    }
  }
}
