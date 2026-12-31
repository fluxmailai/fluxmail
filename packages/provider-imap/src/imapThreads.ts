import { EmailError, type GetMessageOpts, type Message, type Thread, type ThreadOpts } from '@fluxmail/core';
import type { ImapMessageLocation } from './types.js';
import {
  HEADER_NAMES,
  unreadableFolder,
  StoredFolderGoneError,
  UnreadableMessageError,
  fetchMetadata,
} from './imapMessages.js';
import {
  SearchRefusedError,
  searchStep,
  searchTimedOut,
  searchTimeout,
  searchUids,
  untilDeadline,
} from './searchWindows.js';
import { ImapSearch } from './imapSearch.js';

// Thread expansion searches each folder for this many message IDs at once. Each
// ID adds three header criteria, which keeps the command under common IMAP line
// limits.
const THREAD_SEARCH_BATCH = 10;

// How much longer than the deadline a search that is already running, and storing what it found, gets. Giving up on
// it closes the connection, which the thread's messages are read on, so one that is about to finish is worth
// waiting for.
const THREAD_SEARCH_GRACE_MS = 5_000;

// How a server refuses a new connection while it works on an old one's search. A server at its connection limit can
// refuse the sign-in without saying why, which reads as a wrong password.
const UNSERVED_CODES = new Set(['provider_unavailable', 'rate_limited', 'auth_expired']);

/** Reads single messages and collects the messages of a thread. */
export abstract class ImapThreads extends ImapSearch {
  async getMessage(id: string, options?: GetMessageOpts): Promise<Message> {
    return this.fetchMessage(id, true, options?.includeHeaders ?? false);
  }

  protected async fetchMessage(id: string, body: boolean, includeHeaders: boolean): Promise<Message> {
    const location = await this.options.store.findById(id);
    if (!location) throw new EmailError('not_found', `No message with id "${id}"`);
    return this.fetchLocation(location, body, includeHeaders);
  }

  async getThread(id: string, opts?: ThreadOpts): Promise<Thread> {
    const stored = await this.options.store.listByThreadId(id);
    if (!stored.length) throw new EmailError('not_found', `No thread with id "${id}"`);
    const byId = new Map<string, Message>();
    // A draft another mail app saved again takes over the location of its new
    // copy if Drafts was listed first, which removes that copy's stored ID.
    const removed = new Set<string>();
    const closes = this.closes;
    // Folders that couldn't be opened, whose messages the thread leaves out, and the first one's error. A later
    // page fails instead unless the first page was incomplete, so its offsets count the same messages.
    const skipUnreadable = !opts?.storedOnly || opts.skipUnreadable === true;
    const unreadablePaths = new Set<string>();
    let unreadable: EmailError | undefined;
    // Those folders, and ones where the server refused to look for a stored message that moved. A search there
    // could find that message and store it again under a new ID.
    const unsearchedPaths = new Set<string>();
    const leaveOut = (path: string, error: EmailError) => {
      unreadable ??= error;
      unreadablePaths.add(path);
      unsearchedPaths.add(path);
    };
    // A message the server gave no readable reply for, or refused to look for, which the thread leaves out as it
    // does those folders.
    let unreadableMessage: EmailError | undefined;
    // One at a time, as the mailbox lock would run them anyway.
    const fetchAll = async (locations: ImapMessageLocation[]) => {
      for (const location of locations) {
        if (byId.has(location.id) || removed.has(location.id) || unreadablePaths.has(location.mailboxPath)) continue;
        try {
          const message = await this.fetchLocation(location, true, false, removed);
          byId.set(message.id, message);
        } catch (error) {
          // A folder another mail app removed is left out like one that can't be opened, so the thread says it's
          // incomplete and its other messages there aren't tried again.
          if (
            skipUnreadable &&
            (unreadableFolder(error) || error instanceof StoredFolderGoneError) &&
            this.closes === closes
          ) {
            leaveOut(location.mailboxPath, error);
            continue;
          }
          if (skipUnreadable && (error instanceof UnreadableMessageError || error instanceof SearchRefusedError)) {
            unreadableMessage ??= error;
            if (error instanceof SearchRefusedError) unsearchedPaths.add(location.mailboxPath);
            continue;
          }
          // A message another mail app deleted is left out. A removed folder fails a page that can't leave it out.
          if (!(error instanceof EmailError) || error.code !== 'not_found' || error instanceof StoredFolderGoneError)
            throw error;
        }
      }
    };
    // Fetching the stored messages first moves one another mail app saved
    // again to its new UID, so the search below finds it stored instead of
    // storing it again under a new ID.
    await fetchAll(stored);
    let locations = await this.options.store.listByThreadId(id);
    let incomplete = false;
    let searchStalled = false;
    let joined = new Map<string, string | undefined>();
    if (!opts?.storedOnly) {
      ({
        incomplete,
        stalled: searchStalled,
        joined,
      } = await this.searchThreadFolders(id, locations, opts?.searchDeadlineAt, unsearchedPaths, leaveOut));
      locations = await this.options.store.listByThreadId(id);
    }
    try {
      await fetchAll(locations);
    } catch (error) {
      // Replies the search found are read on a new connection, which a server still working on the search it
      // didn't answer may not serve either, or may refuse. The thread then has the messages read so far, and the
      // ones it couldn't read leave it again, so later pages, which read the stored thread, count the same messages.
      if (!searchStalled || !(error instanceof EmailError) || !UNSERVED_CODES.has(error.code) || this.closes !== closes)
        throw error;
      incomplete = true;
      for (const [messageId, previousThreadId] of joined) {
        if (byId.has(messageId)) continue;
        if (previousThreadId === undefined) {
          await this.options.store.remove(messageId);
          continue;
        }
        const row = await this.options.store.findById(messageId);
        if (row) await this.options.store.save({ ...row, threadId: previousThreadId });
      }
    }
    const messages = [...byId.values()].filter((message) => !removed.has(message.id));
    if (!messages.length)
      throw unreadable ?? unreadableMessage ?? new EmailError('not_found', `No thread with id "${id}"`);
    messages.sort((a, b) => a.date.localeCompare(b.date));
    if (unreadablePaths.size || unreadableMessage) incomplete = true;
    return { id, subject: messages[0]?.subject ?? '', messages, ...(incomplete ? { incomplete: true as const } : {}) };
  }

  /**
   * Searches the account's folders for messages that refer to the thread's messages, and stores them in the
   * thread, until no new identifiers turn up. It is incomplete when the deadline or a search the server didn't
   * answer in time stopped it first, the server refused a search, or a folder couldn't be opened or a message
   * couldn't be read. It stalled when a search got no answer in time. `joined` maps each message it added to the
   * thread to the thread it was in before, or to undefined when the search stored it first.
   */
  private async searchThreadFolders(
    id: string,
    stored: ImapMessageLocation[],
    deadlineAt: number | undefined,
    /** Folders the search leaves out. */
    unsearched: ReadonlySet<string>,
    /** Called for a folder the search can't open. */
    leaveOut: (path: string, error: EmailError) => void,
  ): Promise<{ incomplete: boolean; stalled: boolean; joined: Map<string, string | undefined> }> {
    let locations = stored;
    const joined = new Map<string, string | undefined>();
    const folders = await this.refreshFolders();
    const searched = new Set<string>();
    const closes = this.closes;
    let incomplete = false;
    let stalled = false;
    let messageLeftOut = false;
    let refused = false;
    const late = (graceMs = 0) => deadlineAt !== undefined && Date.now() >= deadlineAt + graceMs;
    const pastDeadline = () => {
      if (late()) incomplete = true;
      return incomplete;
    };
    // Folders that already hold the thread's messages, then the inbox, sent and archive folders, are
    // searched first, so a search that reaches its deadline has most likely found the replies.
    const likely = new Set([
      ...locations.map((location) => location.mailboxPath),
      folders.paths.inbox,
      folders.paths.sent,
      folders.paths.archive,
    ]);
    const threadPaths = folders.selectablePaths.filter((value) => value !== folders.paths.all);
    const searchPaths = [
      ...threadPaths.filter((path) => likely.has(path)),
      ...threadPaths.filter((path) => !likely.has(path)),
    ];
    search: while (true) {
      const identifiers = new Set(
        locations
          .flatMap((location) => [location.messageId, location.inReplyTo, ...(location.references ?? [])])
          .filter(Boolean) as string[],
      );
      const pending = [...identifiers].filter((identifier) => !searched.has(identifier));
      if (!pending.length) break;
      pending.forEach((identifier) => searched.add(identifier));
      for (const path of searchPaths) {
        if (pastDeadline()) break search;
        if (unsearched.has(path)) continue;
        // The deadline is also checked between searches and fetches in a folder. A search still running then gets
        // a little longer.
        try {
          await this.withMailbox(path, async (client, uidValidity) => {
            const uids = new Set<number>();
            for (let start = 0; start < pending.length; start += THREAD_SEARCH_BATCH) {
              // Also before the first search, as another call may have held the folder's lock until now.
              if (pastDeadline()) break;
              try {
                const asked = searchStep(() =>
                  searchUids(client, {
                    or: pending
                      .slice(start, start + THREAD_SEARCH_BATCH)
                      .flatMap((identifier) => HEADER_NAMES.map((name) => ({ header: { [name]: identifier } }))),
                  }),
                );
                let found =
                  deadlineAt === undefined
                    ? await asked
                    : await untilDeadline(client, asked, deadlineAt + THREAD_SEARCH_GRACE_MS);
                // A change that waits behind the search would fail if the connection closed.
                if (!found && this.unlockedChanges) found = await asked;
                if (!found) {
                  // The server is still working on the search, so the connection can't answer anything else.
                  if (this.imap === client) this.imap = undefined;
                  client.close();
                  throw searchTimeout();
                }
                for (const uid of found) uids.add(uid);
              } catch (error) {
                // The other searches may still find replies.
                if (!(error instanceof SearchRefusedError)) throw error;
                refused = true;
              }
            }
            for (const uid of uids) {
              if (late(THREAD_SEARCH_GRACE_MS)) {
                incomplete = true;
                return;
              }
              const existing = await this.options.store.findByLocation(path, uidValidity, uid);
              if (existing) {
                if (existing.threadId !== id) {
                  if (!joined.has(existing.id)) joined.set(existing.id, existing.threadId);
                  await this.options.store.save({ ...existing, threadId: id });
                }
                continue;
              }
              // A message that can't be read stays out of the thread, which is then incomplete.
              const fetched = await fetchMetadata(client, uid, HEADER_NAMES).catch((error: unknown) => {
                if (!(error instanceof UnreadableMessageError)) throw error;
                messageLeftOut = true;
                return undefined;
              });
              if (!fetched) continue;
              const message = await this.toMessage(client, path, uidValidity, fetched, { threadId: id });
              if (!joined.has(message.id)) joined.set(message.id, undefined);
            }
          });
        } catch (error) {
          if (this.closes !== closes) throw error;
          // A server that didn't answer a search in time may still be working on it, and may not answer another
          // search or another connection until it finishes, so the search ends here as it does at the deadline.
          if (searchTimedOut(error)) {
            incomplete = true;
            stalled = true;
            break search;
          }
          if (!unreadableFolder(error)) throw error;
          leaveOut(path, error);
        }
        if (incomplete) break search;
      }
      // The search can replace stale locations as well as add new ones, so
      // the next pass starts from what is stored now.
      locations = await this.options.store.listByThreadId(id);
    }
    return { incomplete: incomplete || refused || messageLeftOut || unsearched.size > 0, stalled, joined };
  }
}
