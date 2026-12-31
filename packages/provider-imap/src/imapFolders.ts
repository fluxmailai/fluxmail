import { AsyncLocalStorage } from 'node:async_hooks';
import { ImapFlow, type ListResponse } from 'imapflow';
import {
  EmailError,
  findByFolderName,
  FolderDeleteRefusedError,
  folderHasMessages,
  folderHasSubfolders,
  FolderNameError,
  folderAlreadyThere,
  FolderMoveRefusedError,
  folderMovedIntoItself,
  movedFolderTakesRole,
  FolderNotFoundError,
  FolderRenameRefusedError,
  folderNameTaken,
  renamedFolderName,
  systemFolderNotMovable,
  systemFolderNotRenamable,
  folderPathLevels,
  isFolderRoleName,
  newFolderName,
  systemFolderNotDeletable,
  type Folder,
  type FolderRole,
  type Label,
  type RenamedFolder,
} from '@fluxmail/core';
import { isDroppedConnection, mapImapError } from './errors.js';
import { findMailboxPath, newFolderRoleConflict, resolveFolders, samePath, type ResolvedFolders } from './folders.js';
import type { FolderWarning } from './types.js';
import { ImapConnection } from './imapConnection.js';

/** Response codes for a CREATE the server can't do right now, rather than one it won't do with this name. */
const TEMPORARY_CREATE_CODES = new Set([
  'LIMIT',
  'OVERQUOTA',
  'UNAVAILABLE',
  'SERVERBUG',
  'INUSE',
  'CONTACTADMIN',
  'THROTTLED',
]);

/**
 * The error for a server's NO or BAD reply to CREATE. The message leaves out the server's text, so it can reach
 * the caller; the RFC 5530 code, when there is one, is a fixed word. A reply without a code doesn't say whether
 * the name or a server limit is the reason, so the message names both.
 */
function createRefusal(error: unknown, path: string): EmailError {
  const mapped = mapImapError(error, 'folders');
  const code = (error as { serverResponseCode?: string }).serverResponseCode;
  if (code && TEMPORARY_CREATE_CODES.has(code)) return mapped;
  if (code === 'NOPERM') {
    return new EmailError(
      'permission_denied',
      `The mail server does not allow creating the folder "${path}".`,
      undefined,
      mapped.failure,
    );
  }
  const reply = code && /^[A-Z][A-Z0-9-]{0,31}$/.test(code) ? ` (${code})` : '';
  return new FolderNameError(
    `The mail server would not create the folder "${path}"${reply}. The server may not allow the name, or may have reached a folder limit. Try a different name once; if that also fails, the limit is the likely cause.`,
    mapped.failure,
  );
}

/**
 * The error for a failed STATUS or DELETE while deleting a folder. A NO or BAD reply gets a message Fluxmail wrote,
 * without the server's text; temporary response codes, and failures without a reply, keep the usual mapping.
 */
function deleteRefusal(error: unknown, path: string): EmailError {
  // imapflow's STATUS reports a mailbox that no longer exists with its own error, not the server's reply.
  if ((error as { code?: string } | undefined)?.code === 'NotFound') return new FolderNotFoundError(path);
  const mapped = mapImapError(error, 'folders');
  if (!(error as { responseStatus?: string } | undefined)?.responseStatus) return mapped;
  const code = (error as { serverResponseCode?: string }).serverResponseCode;
  if (code && TEMPORARY_CREATE_CODES.has(code)) return mapped;
  if (code === 'NOPERM') {
    return new FolderNameError(
      `The mail server does not allow deleting the folder "${path}".`,
      mapped.failure,
      'permission_denied',
    );
  }
  if (code === 'NONEXISTENT') return new FolderNotFoundError(path);
  if (code === 'HASCHILDREN') return folderHasSubfolders(path);
  const reply = code && /^[A-Z][A-Z0-9-]{0,31}$/.test(code) ? ` (${code})` : '';
  return new FolderDeleteRefusedError(`The mail server would not delete the folder "${path}"${reply}.`, mapped.failure);
}

/**
 * The error for a server's NO or BAD reply to RENAME. The message leaves out the server's text, so it can reach
 * the caller; temporary response codes keep the usual mapping.
 */
function renameRefusal(error: unknown, path: string, target: string, move = false): EmailError {
  const Refused = move ? FolderMoveRefusedError : FolderRenameRefusedError;
  const mapped = mapImapError(error, 'folders');
  const code = (error as { serverResponseCode?: string }).serverResponseCode;
  if (code && TEMPORARY_CREATE_CODES.has(code)) return mapped;
  if (code === 'NOPERM') {
    return new FolderNameError(
      `The mail server does not allow ${move ? 'moving' : 'renaming'} the folder "${path}".`,
      mapped.failure,
      'permission_denied',
    );
  }
  if (code === 'NONEXISTENT') return new FolderNotFoundError(path);
  if (code === 'ALREADYEXISTS') return (move ? folderAlreadyThere : folderNameTaken)(target, mapped.failure);
  const reply = code && /^[A-Z][A-Z0-9-]{0,31}$/.test(code) ? ` (${code})` : '';
  return new Refused(
    move
      ? `The mail server would not move the folder "${path}" to "${target}"${reply}.`
      : `The mail server would not rename the folder "${path}" to "${target}"${reply}. The server may not allow the name.`,
    mapped.failure,
  );
}

/** Fails unless STATUS reports that the mailbox at `path` is empty. */
async function requireNoMessages(client: ImapFlow, path: string): Promise<void> {
  let status: Awaited<ReturnType<ImapFlow['status']>> | false;
  try {
    status = await client.status(path, { messages: true });
  } catch (error) {
    throw deleteRefusal(error, path);
  }
  // Without a count, the folder can't be shown to be empty, so it stays. imapflow answers false both for a
  // dropped connection and for a server that refuses STATUS, such as one that lets the user list the folder but
  // not read it.
  if (!status) {
    if (!client.usable) throw connectionClosed();
    throw new FolderDeleteRefusedError(
      `The mail server would not count the messages in "${path}", so the folder was not deleted. This account may not be allowed to read it.`,
    );
  }
  if (typeof status.messages !== 'number') {
    throw new EmailError(
      'provider_unavailable',
      `The mail server did not say how many messages "${path}" has, so the folder was not deleted.`,
      undefined,
      { provider: 'imap', phase: 'folders', reason: 'invalid_response' },
    );
  }
  if (status.messages > 0) throw folderHasMessages(path, status.messages);
}

/** imapflow sends nothing, and reports nothing, on a connection that is no longer signed in. */
function connectionClosed(): EmailError {
  return new EmailError(
    'provider_unavailable',
    'The IMAP connection closed before the folder was deleted.',
    undefined,
    {
      provider: 'imap',
      phase: 'folders',
      reason: 'connection_reset',
    },
  );
}

async function deleteMailbox(client: ImapFlow, path: string): Promise<void> {
  let result: Awaited<ReturnType<ImapFlow['mailboxDelete']>> | undefined;
  try {
    result = await client.mailboxDelete(path);
  } catch (error) {
    throw deleteRefusal(error, path);
  }
  if (!result) throw connectionClosed();
}

/** A name with the namespace prefix the server keeps folders under. INBOX in the prefix matches in any case. */
function withNamespacePrefix(name: string, prefix: string | undefined): string {
  if (!prefix || name.startsWith(prefix)) return name;
  const inbox = /^inbox/i.test(prefix) && name.slice(0, prefix.length).toUpperCase() === prefix.toUpperCase();
  return inbox ? `${prefix}${name.slice(prefix.length)}` : `${prefix}${name}`;
}

/** Whether the server lists a mailbox as one that can't have folders inside it. */
function holdsNoFolders(folders: ResolvedFolders, path: string): boolean {
  const entry = folders.listing.find((candidate) => candidate.path === path);
  return Boolean(entry && [...entry.flags].some((flag) => flag.toLowerCase() === '\\noinferiors'));
}

function noFoldersInside(path: string): FolderNameError {
  return new FolderNameError(`The mail server doesn't allow folders inside "${path}". Choose another parent folder.`);
}

const UNREAD_COUNTS_LIMITED = Symbol('fluxmail.unreadCountsLimited');
type CommandRunner = {
  run?: (command: string, ...args: unknown[]) => Promise<unknown>;
  [UNREAD_COUNTS_LIMITED]?: true;
};

/** The unread count limit of the folder listing a command belongs to. It starts at the listing's first STATUS. */
const unreadCountLimit = new AsyncLocalStorage<{ until?: number }>();

/**
 * Makes the STATUS commands a folder listing sends fail at once after UNREAD_COUNTS_MS. A server with
 * LIST-STATUS returns unread counts with the listing. For any other, imapflow sends one STATUS per folder,
 * in the order the server listed them, so the folders it doesn't reach in time have no count. The inbox,
 * which imapflow may list last, still gets one. A STATUS already sent may finish after the limit. Other
 * commands, and a STATUS another operation sends on the same connection, pass through.
 */
function limitUnreadCounts(client: ImapFlow) {
  // A marker on the client rather than a set of clients, so a wrapper around a reused client finds it too.
  // A changed imapflow without run lists every count, as before.
  const runner = client as unknown as CommandRunner;
  const run = runner.run;
  if (runner[UNREAD_COUNTS_LIMITED] || typeof run !== 'function') return;
  runner[UNREAD_COUNTS_LIMITED] = true;
  runner.run = function (this: unknown, command, ...args) {
    const limit = command === 'STATUS' ? unreadCountLimit.getStore() : undefined;
    if (limit) {
      limit.until ??= Date.now() + UNREAD_COUNTS_MS;
      const inbox = typeof args[0] === 'string' && args[0].toUpperCase() === 'INBOX';
      if (Date.now() >= limit.until && !inbox) return Promise.reject(new Error('Unread count limit'));
    }
    return run.call(this, command, ...args);
  };
}

/**
 * How long a connection's folder listing serves its later searches and flag
 * changes. Listing folders takes the server two commands, and a search only
 * needs it to turn a folder name or role into a path.
 */
const FOLDER_LISTING_MS = 60_000;

/**
 * How long listFolders keeps asking a server without LIST-STATUS for unread
 * counts. It sends one STATUS per folder, which a mailbox with hundreds of
 * folders on a slow server can't finish before the caller gives up. Folders it
 * doesn't reach in time are listed without a count. A listing that connects
 * again after a dropped connection keeps the same limit.
 */
const UNREAD_COUNTS_MS = 20_000;
export const FOLDER_LISTING = Symbol('fluxmail.folderListing');
export type ListingClient = ImapFlow & { [FOLDER_LISTING]?: { listing: ListResponse[]; at: number } };
/**
 * When each account last created or deleted a folder here, so its other
 * connections list their folders again instead of using an older listing.
 */
const folderChanges = new Map<string, number>();

function noteFolderChange(accountId: string): void {
  const now = Date.now();
  for (const [id, at] of folderChanges) if (now - at >= FOLDER_LISTING_MS) folderChanges.delete(id);
  folderChanges.set(accountId, now);
}

/** Lists the mailbox's folders and resolves their roles, and creates, renames, moves and deletes folders. */
export abstract class ImapFolders extends ImapConnection {
  protected resolved?: ResolvedFolders;

  /**
   * Resolve folder roles. Unread counts are only requested by listFolders: a
   * server without LIST-STATUS answers them with one STATUS command per folder,
   * which would spend the search deadline before the search starts.
   */
  protected async refreshFolders(clientOverride?: ImapFlow, unreadCounts = false): Promise<ResolvedFolders> {
    const closes = this.closes;
    const limit = {};
    for (let attempt = 0; ; attempt++) {
      let client: ImapFlow | undefined;
      try {
        client = clientOverride ?? (await this.client());
        // Timed from before the request, so a folder change made while the server answered counts as newer.
        const at = Date.now();
        let listing: ListResponse[];
        if (unreadCounts) {
          limitUnreadCounts(client);
          const counting = client;
          listing = await unreadCountLimit.run(limit, () => counting.list({ statusQuery: { unseen: true } }));
        } else listing = await client.list({});
        (client as ListingClient)[FOLDER_LISTING] = { listing, at };
        this.resolved = resolveFolders(listing, this.options.credentials.folderOverrides);
        return this.resolved;
      } catch (error) {
        const mapped = mapImapError(error, 'folders');
        // LIST changes nothing, so a connection the server dropped is replaced once.
        // Callers supplying a client own its lifetime.
        if (client && !clientOverride && attempt === 0 && this.closes === closes && isDroppedConnection(mapped)) {
          if (this.imap === client) this.imap = undefined;
          client.close();
          continue;
        }
        throw mapped;
      }
    }
  }

  /**
   * Folder roles from the listing the connection took in the last minute, when
   * it has one and it places the folder a search names. A search of every
   * folder lists them again, so it never misses one another mail app made.
   * Only for calls that can run again: with reused, the caller lists the
   * folders again after staleListing errors.
   */
  protected async recentFolders(
    clientOverride?: ImapFlow,
    folder?: string,
  ): Promise<{ folders: ResolvedFolders; reused: boolean }> {
    const client: ListingClient = clientOverride ?? (await this.client());
    const kept = client[FOLDER_LISTING];
    const changed = folderChanges.get(this.options.accountId) ?? 0;
    if (kept && kept.at > changed && Date.now() - kept.at < FOLDER_LISTING_MS) {
      const folders = resolveFolders(kept.listing, this.options.credentials.folderOverrides);
      const placed =
        folder === undefined ||
        this.rolePath(folder as FolderRole, folders) !== undefined ||
        findMailboxPath(folders.selectablePaths, folder) !== undefined;
      if (placed) {
        this.resolved = folders;
        return { folders, reused: true };
      }
    }
    return { folders: await this.refreshFolders(clientOverride), reused: false };
  }

  async getFolderWarnings(): Promise<FolderWarning[]> {
    return (await this.refreshFolders()).warnings;
  }

  async testConnection(): Promise<void> {
    await this.refreshFolders();
    try {
      this.smtp ??= this.buildSmtp();
      await this.smtp.verify();
    } catch (error) {
      throw mapImapError(error, 'smtp', this.options.credentials.smtp.security === 'tls');
    }
  }

  async listFolders(): Promise<Folder[]> {
    return (await this.refreshFolders(undefined, true)).folders;
  }

  /**
   * Creates a mailbox and any missing parents. Levels of the name are split at the server's own hierarchy
   * separator, as folder names list them, and a server that keeps folders under a namespace prefix such as
   * "INBOX." gets that prefix added when the name lacks it. An existing folder is returned unchanged.
   */
  async createFolder(name: string): Promise<Folder> {
    try {
      return await this.createListedFolder(name);
    } finally {
      noteFolderChange(this.options.accountId);
    }
  }

  private async createListedFolder(name: string): Promise<Folder> {
    const requested = newFolderName(name);
    let folders = await this.refreshFolders();
    const existing = this.existingFolder(folders, requested);
    if (existing) return existing;
    if (/[%*]/.test(requested)) {
      throw new FolderNameError('IMAP folder names cannot contain % or *.');
    }
    const client = await this.client();
    const delimiter = folders.delimiter ?? client.namespace?.delimiter ?? undefined;
    folderPathLevels(requested, delimiter);
    // imapflow adds the namespace prefix the same way to every path it sends.
    const prefix = client.namespace?.prefix;
    const levels = folderPathLevels(withNamespacePrefix(requested, prefix), delimiter);
    const target = levels.join(delimiter ?? '');
    if (target !== requested) {
      const listed = this.existingFolder(folders, target);
      if (listed) return listed;
    }
    // Every level that doesn't exist yet is created, parents first. A level under an existing parent uses the
    // parent's listed spelling, so a name typed in another Unicode form doesn't create a second parent.
    const missing: string[] = [];
    let path = '';
    for (let depth = 1; depth <= levels.length; depth++) {
      path = depth === 1 ? levels[0]! : `${path}${delimiter}${levels[depth - 1]}`;
      if (depth < levels.length) {
        // The namespace prefix is where folders live, not a folder to create; imapflow would prefix it again.
        if (prefix && delimiter && prefix.startsWith(`${path}${delimiter}`)) continue;
        const listed = this.listedMailbox(folders, path, true);
        if (listed) {
          if (holdsNoFolders(folders, listed)) throw noFoldersInside(listed);
          path = listed;
          continue;
        }
        if (isFolderRoleName(path)) throw new FolderNameError(`"${path}" is a system folder. Choose another name.`);
      }
      missing.push(path);
    }
    const conflict = newFolderRoleConflict(folders, missing, this.options.credentials.folderOverrides);
    if (conflict) throw new FolderNameError(conflict);
    let created = target;
    for (let index = 0; index < missing.length; index++) {
      const wanted = missing[index]!;
      let actual: string;
      try {
        // A refused level re-lists the folders, which can replace a dropped connection.
        const client = await this.client();
        const result = await this.unlockedChange(() => client.mailboxCreate(wanted));
        // imapflow sends nothing, and reports nothing, on a connection that is no longer signed in.
        if (!result) {
          throw new EmailError(
            'provider_unavailable',
            'The IMAP connection closed before the folder was created.',
            undefined,
            { provider: 'imap', phase: 'folders', reason: 'connection_reset' },
          );
        }
        actual = result.path ?? wanted;
      } catch (error) {
        if (error instanceof EmailError) throw error;
        // Only a NO or BAD reply refuses the name; anything else, such as a dropped connection, is mapped as usual.
        if (!(error as { responseStatus?: string } | undefined)?.responseStatus) throw mapImapError(error, 'folders');
        folders = await this.refreshFolders();
        // Many servers refuse an existing name with a plain NO rather than ALREADYEXISTS, and ones that ignore
        // case refuse a name that differs only in case. A reply with another code is about something else.
        const code = (error as { serverResponseCode?: string }).serverResponseCode;
        const listed = this.listedMailbox(folders, wanted, Boolean(code) && code !== 'ALREADYEXISTS');
        if (!listed) {
          const parent = delimiter ? wanted.slice(0, Math.max(wanted.lastIndexOf(delimiter), 0)) : '';
          throw parent && holdsNoFolders(folders, parent) ? noFoldersInside(parent) : createRefusal(error, wanted);
        }
        actual = listed;
      }
      // Later levels go under the spelling the server lists.
      if (actual !== wanted) {
        for (let later = index + 1; later < missing.length; later++) {
          missing[later] = `${actual}${missing[later]!.slice(wanted.length)}`;
        }
      }
      created = actual;
    }
    folders = await this.refreshFolders();
    const listed = this.listedMailbox(folders, created);
    // A folder that a configured override names now holds its role, and is still the folder that was asked for.
    const folder = folders.folders.find((candidate) => candidate.id === listed);
    if (folder) return folder;
    throw new EmailError(
      'provider_unavailable',
      `The mail server accepted the folder "${created}" but does not list it.`,
      undefined,
      { provider: 'imap', phase: 'folders', reason: 'invalid_response' },
    );
  }

  /**
   * The folder a name already refers to. A mailbox that can't hold messages is rejected, and so is a role folder,
   * unless a configured override gave it the role: that folder is an ordinary one the user chose by name.
   */
  private existingFolder(folders: ResolvedFolders, name: string): Folder | undefined {
    const path = findMailboxPath(folders.selectablePaths, name);
    if (path) {
      const folder = folders.folders.find((candidate) => candidate.id === path)!;
      if (folder.role && folder.roleSource !== 'user') {
        throw new FolderNameError(`"${path}" is the ${folder.role} folder. Choose another name.`);
      }
      return folder;
    }
    const listed = findMailboxPath(folders.listedPaths, name);
    if (listed) throw new FolderNameError(`A folder named "${listed}" exists but can't hold messages.`);
    return undefined;
  }

  /**
   * The listed path for a mailbox, ignoring case only when no exact spelling exists. With `exact`, only the
   * spelling counts, except for INBOX, whose name never depends on case.
   */
  private listedMailbox(folders: ResolvedFolders, path: string, exact = false): string | undefined {
    const listed = findMailboxPath(folders.listedPaths, path);
    if (listed || (exact && path.toUpperCase() !== 'INBOX')) return listed;
    return findByFolderName(folders.listedPaths, path, (item) => item, true);
  }

  /**
   * Deletes an empty mailbox. IMAP DELETE also destroys the messages in a mailbox, so the folders are listed
   * again, the mailbox's messages are counted with STATUS, and DELETE follows. IMAP has no command that deletes
   * a mailbox only if it is empty, so a message another mail app or a server filter files there between STATUS
   * and DELETE is lost with the mailbox.
   */
  async deleteFolder(folder: string): Promise<Folder> {
    try {
      return await this.deleteListedFolder(folder);
    } finally {
      noteFolderChange(this.options.accountId);
    }
  }

  private async deleteListedFolder(folder: string): Promise<Folder> {
    const requested = folder.trim();
    if (!requested) throw new FolderNameError('The folder name is empty.');
    const folders = await this.refreshFolders();
    const client = await this.client();
    const prefix = client.namespace?.prefix;
    // A folder is named by its path, which is also its ID, or, like move_emails, by a role word. A \Noselect
    // parent is listed too, and a name without the namespace prefix finds the folder create_folder made for it.
    // A listed path wins over a role word, so a leftover "Spam" folder beside a flagged Junk folder can be named.
    const listedPath = (name: string) =>
      findMailboxPath(folders.selectablePaths, name) ?? findMailboxPath(folders.listedPaths, name);
    const path =
      listedPath(requested) ??
      listedPath(withNamespacePrefix(requested, prefix)) ??
      (isFolderRoleName(requested) ? this.rolePath(requested.toLowerCase() as FolderRole, folders) : undefined);
    if (path === undefined && isFolderRoleName(requested)) throw systemFolderNotDeletable(requested);
    const entry = path === undefined ? undefined : folders.listing.find((candidate) => candidate.path === path);
    if (path === undefined || !entry) throw new FolderNotFoundError(requested);
    const listed = folders.folders.find((candidate) => candidate.id === path);
    // resolveFolders applies an override only when it matches a selectable folder, so the setting is read too.
    const overrides = this.options.credentials.folderOverrides ?? {};
    const overrideRole =
      (Object.keys(overrides) as Array<keyof typeof overrides>).find((role) => {
        const target = overrides[role];
        return target !== undefined && samePath(target, path);
      }) ?? (listed?.roleSource === 'user' ? listed.role : undefined);
    if (overrideRole) {
      throw new FolderDeleteRefusedError(
        `"${path}" is set as this account's ${overrideRole} folder, so deleting it would break that setting. Choose another ${overrideRole} folder for the account first.`,
      );
    }
    // A special-use flag, reported or guessed from a localized name, marks a folder mail apps use for a role.
    if (/^inbox$/i.test(path) || listed?.role || entry.specialUse) throw systemFolderNotDeletable(path);
    const delimiter = entry.delimiter || folders.delimiter;
    const hasChildren =
      [...entry.flags].some((flag) => flag.toLowerCase() === '\\haschildren') ||
      (Boolean(delimiter) &&
        folders.listedPaths.some((candidate) => candidate !== path && candidate.startsWith(`${path}${delimiter}`)));
    if (hasChildren) throw folderHasSubfolders(path);
    // imapflow adds the namespace prefix to every path it sends, so a folder outside the personal namespace, such
    // as a shared one, would be counted and deleted under another name.
    if (prefix && !path.startsWith(prefix)) {
      throw new FolderDeleteRefusedError(
        `"${path}" is outside this account's own folders, so Fluxmail can't delete it.`,
      );
    }

    // A \Noselect mailbox holds no messages, and servers refuse STATUS on one.
    if (!entry.flags.has('\\Noselect')) await requireNoMessages(client, path);
    try {
      await this.unlockedChange(() => deleteMailbox(client, path));
    } finally {
      // The listing no longer matches the server whether or not the delete went through. Listing again keeps
      // folder roles available to reads running at the same time.
      try {
        await this.refreshFolders();
      } catch {
        this.resolved = undefined;
      }
    }
    // imapflow subscribes to the mailboxes it creates, and DELETE leaves the subscription, which some mail apps
    // show as a folder that can't be opened. The folder is already gone, so a refusal here changes nothing.
    try {
      await client.mailboxUnsubscribe(path);
    } catch {
      // Ignored: the subscription only decides which folders mail apps show.
    }
    return listed ?? { id: path, name: path };
  }

  /**
   * Renames a mailbox in place with RENAME, which carries its subfolders and messages along. A folder's ID is
   * its path, so the folder and its subfolders are listed under new IDs afterwards. Their messages keep their
   * IDs when the store can move its locations.
   */
  async renameFolder(folder: string, name: string): Promise<RenamedFolder> {
    const found = await this.mailboxToChange(folder, false);
    const { path, delimiter } = found;
    const leaf = renamedFolderName(name, delimiter || undefined);
    if (/[%*]/.test(leaf)) throw new FolderNameError('IMAP folder names cannot contain % or *.');
    const cut = delimiter ? path.lastIndexOf(delimiter) : -1;
    const target = cut >= 0 ? `${path.slice(0, cut + delimiter!.length)}${leaf}` : leaf;
    return this.renameMailboxTo(found, target, false);
  }

  /**
   * Moves a mailbox under another one, or to the top level, with RENAME, which carries its subfolders and
   * messages along. The folder keeps its own name.
   */
  async moveFolder(folder: string, parent: string | null): Promise<RenamedFolder> {
    const destination = parent?.trim();
    if (parent !== null && !destination) throw new FolderNameError('The destination folder name is empty.');
    const found = await this.mailboxToChange(folder, true);
    const { folders, prefix, path, delimiter } = found;
    if (!delimiter) {
      throw new FolderMoveRefusedError("This mail server doesn't keep folders inside other folders.");
    }
    const leaf = path.slice(path.lastIndexOf(delimiter) + delimiter.length);
    const within = (candidate: string, root: string | undefined) =>
      root !== undefined && (candidate === root || candidate.startsWith(`${root}${delimiter}`));
    const trash = this.rolePath('trash', folders);
    if (trash !== undefined && within(path, trash)) {
      throw new FolderMoveRefusedError(`"${path}" is in the trash, so it can't be moved.`);
    }
    let target: string;
    if (!destination) {
      // The top level of a server that keeps folders under a prefix such as "INBOX." is that prefix.
      target = `${prefix ?? ''}${leaf}`;
    } else {
      const listedPath = (value: string) =>
        findMailboxPath(folders.selectablePaths, value) ?? findMailboxPath(folders.listedPaths, value);
      const parentPath =
        listedPath(destination) ??
        listedPath(withNamespacePrefix(destination, prefix)) ??
        (isFolderRoleName(destination) ? this.rolePath(destination.toLowerCase() as FolderRole, folders) : undefined);
      if (parentPath === undefined) throw new FolderNotFoundError(destination);
      if (within(parentPath, path)) throw folderMovedIntoItself(path, parentPath);
      if (within(parentPath, trash)) {
        throw new FolderMoveRefusedError(
          parentPath === trash
            ? `"${parentPath}" is the trash folder, so a folder can't be moved into it.`
            : `"${parentPath}" is in the trash, so a folder can't be moved into it.`,
        );
      }
      if (holdsNoFolders(folders, parentPath)) throw noFoldersInside(parentPath);
      // imapflow adds the personal prefix to every path but INBOX, so INBOX only holds folders when the prefix
      // starts with it. Folders other users or the organization share live under their own prefixes.
      const inboxParent = parentPath.toUpperCase() === 'INBOX' && /^inbox/i.test(prefix ?? '');
      if ((prefix && !parentPath.startsWith(prefix) && !inboxParent) || found.inForeignNamespace(parentPath)) {
        throw new FolderMoveRefusedError(
          `"${parentPath}" is outside this account's own folders, so Fluxmail can't move a folder into it.`,
        );
      }
      target = `${parentPath}${delimiter}${leaf}`;
    }
    return this.renameMailboxTo(found, target, true);
  }

  /**
   * The mailbox a rename or move names, by its path, which is also its ID, or by a role word, after the checks
   * both share: it exists, no account setting relies on it or on a folder inside it, it isn't a system folder,
   * and it is one of the account's own folders.
   */
  private async mailboxToChange(folder: string, move: boolean) {
    const Refused = move ? FolderMoveRefusedError : FolderRenameRefusedError;
    const systemFolder = move ? systemFolderNotMovable : systemFolderNotRenamable;
    const verb = move ? 'move' : 'rename';
    const requested = folder.trim();
    if (!requested) throw new FolderNameError('The folder name is empty.');
    const folders = await this.refreshFolders();
    const client = await this.client();
    const prefix = client.namespace?.prefix;
    // The folder is named the way delete_folder names one: by path, which is also its ID, or by a role word.
    const listedPath = (value: string) =>
      findMailboxPath(folders.selectablePaths, value) ?? findMailboxPath(folders.listedPaths, value);
    const path =
      listedPath(requested) ??
      listedPath(withNamespacePrefix(requested, prefix)) ??
      (isFolderRoleName(requested) ? this.rolePath(requested.toLowerCase() as FolderRole, folders) : undefined);
    if (path === undefined && isFolderRoleName(requested)) throw systemFolder(requested);
    const entry = path === undefined ? undefined : folders.listing.find((candidate) => candidate.path === path);
    if (path === undefined || !entry) throw new FolderNotFoundError(requested);
    const listed = folders.folders.find((candidate) => candidate.id === path);
    const previous: Folder = listed ?? { id: path, name: path };
    const delimiter = entry.delimiter || folders.delimiter;
    const inside = (candidate: string) => Boolean(delimiter) && candidate.startsWith(`${path}${delimiter}`);
    // A renamed folder takes its subfolders' paths with it, so a setting that names one of them breaks too.
    const overrides = this.options.credentials.folderOverrides ?? {};
    const roles = Object.keys(overrides) as Array<keyof typeof overrides>;
    const overrideOf = (matches: (target: string) => boolean) =>
      roles.find((role) => overrides[role] !== undefined && matches(overrides[role]));
    const ownRole =
      overrideOf((target) => samePath(target, path)) ?? (listed?.roleSource === 'user' ? listed.role : undefined);
    // Overrides match folder names without regard to case, as samePath does.
    const root = `${path}${delimiter ?? ''}`;
    const heldRole =
      ownRole ??
      overrideOf(
        (target) => Boolean(delimiter) && target.length > root.length && samePath(target.slice(0, root.length), root),
      );
    if (heldRole) {
      throw new Refused(
        `"${path}" ${ownRole ? 'is set as' : 'holds'} this account's ${heldRole} folder, so ${move ? 'moving' : 'renaming'} it would break that setting. Choose another ${heldRole} folder for the account first.`,
      );
    }
    // A special-use flag, reported or guessed from a localized name, marks a folder mail apps use for a role.
    if (/^inbox$/i.test(path) || listed?.role || entry.specialUse) throw systemFolder(path);
    // imapflow adds the namespace prefix to every path it sends, so a folder outside the personal namespace, such
    // as a shared one, would be renamed under another name.
    // A server with no personal prefix still keeps other users' and shared folders under prefixes of their own.
    const foreign = [...(client.namespaces?.other || []), ...(client.namespaces?.shared || [])]
      .map((namespace) => namespace.prefix)
      .filter((value): value is string => Boolean(value));
    const inForeignNamespace = (candidate: string) => foreign.some((value) => candidate.startsWith(value));
    if ((prefix && !path.startsWith(prefix)) || inForeignNamespace(path)) {
      throw new Refused(`"${path}" is outside this account's own folders, so Fluxmail can't ${verb} it.`);
    }
    return { folders, client, prefix, path, previous, delimiter: delimiter || undefined, inside, inForeignNamespace };
  }

  /** Sends RENAME for a mailbox mailboxToChange found, and brings the folder list, locations and subscriptions along. */
  private async renameMailboxTo(
    found: Awaited<ReturnType<ImapFolders['mailboxToChange']>>,
    target: string,
    move: boolean,
  ): Promise<RenamedFolder> {
    if (target === found.path) return { folder: found.previous, previous: found.previous };
    try {
      return await this.renameListedMailbox(found, target, move);
    } finally {
      noteFolderChange(this.options.accountId);
    }
  }

  private async renameListedMailbox(
    found: Awaited<ReturnType<ImapFolders['mailboxToChange']>>,
    target: string,
    move: boolean,
  ): Promise<RenamedFolder> {
    const { folders, client, path, previous, delimiter, inside } = found;
    if (isFolderRoleName(target)) {
      throw move
        ? movedFolderTakesRole(target)
        : new FolderNameError(`"${target}" is a system folder. Choose another name.`);
    }
    // A name that the next listing would read as a role folder, such as a localized trash name, is refused too.
    const conflict = newFolderRoleConflict(folders, [target], this.options.credentials.folderOverrides);
    if (conflict) throw new FolderNameError(conflict);
    // A name that differs from this folder's only in case is this folder, not another one.
    const taken = this.listedMailbox(folders, target);
    if (taken && taken !== path) throw (move ? folderAlreadyThere : folderNameTaken)(taken);

    const moved = folders.listing.filter((candidate) => candidate.path === path || inside(candidate.path));
    let renamedTo = target;
    let failure: EmailError | undefined;
    try {
      const result = await this.unlockedChange(() => client.mailboxRename(path, target));
      // imapflow sends nothing, and reports nothing, on a connection that is no longer signed in.
      if (result) renamedTo = result.newPath ?? target;
      else failure = connectionClosed();
    } catch (error) {
      // Only a NO or BAD reply refuses the rename; anything else, such as a dropped connection, is mapped as usual.
      failure =
        error instanceof EmailError
          ? error
          : (error as { responseStatus?: string } | undefined)?.responseStatus
            ? renameRefusal(error, path, target, move)
            : mapImapError(error, 'folders');
    }
    // The listing no longer matches the server whether or not the rename went through. Listing again keeps
    // folder roles available to reads running at the same time.
    let relisted: ResolvedFolders | undefined;
    try {
      relisted = await this.refreshFolders();
    } catch {
      this.resolved = undefined;
    }
    if (failure) {
      // A connection can drop after the server renamed the folder and before its reply arrived. A folder that is
      // gone from its old path and listed at the new one was renamed.
      const applied =
        relisted !== undefined && !relisted.listedPaths.includes(path) && relisted.listedPaths.includes(target);
      if (!applied) throw failure;
    }
    // A server can answer OK and put the folder somewhere else, or nowhere. Without the folder at its new path,
    // nothing else follows it there.
    if (relisted && this.listedMailbox(relisted, renamedTo) === undefined) {
      // Not a refusal: the mailbox may have changed. The message is Fluxmail's own, so it reaches the caller.
      throw new FolderNameError(
        `The mail server answered that it ${move ? 'moved' : 'renamed'} "${path}", but lists no folder at "${renamedTo}". The folder may now be somewhere else${move ? ', since some servers only rename a folder within its parent' : ''}. List the folders to find it, and list its messages again for their IDs.`,
      );
    }
    // The stored message locations follow the folder, so message IDs from before the rename keep working. A
    // failure here only means those messages are listed under new IDs.
    try {
      await this.options.store.renameMailbox?.(path, renamedTo, delimiter || undefined);
    } catch {
      // Ignored: the rename is done, and stale locations are dropped when their folder is next opened.
    }
    // Many servers leave subscriptions on the old names, which some mail apps show as folders that can't be opened
    // while hiding the renamed ones. The rename is already done, so a refusal here changes nothing.
    for (const item of moved) {
      if (!item.subscribed) continue;
      try {
        // A dropped connection was replaced when the folders were listed again.
        const current = await this.client();
        await current.mailboxUnsubscribe(item.path);
        await current.mailboxSubscribe(`${renamedTo}${item.path.slice(path.length)}`);
      } catch {
        // Ignored: subscriptions only decide which folders mail apps show.
      }
    }
    // The rename is done. If the folders can't be listed again, the new path still names the folder.
    let after = relisted;
    if (!after) {
      try {
        after = await this.refreshFolders();
      } catch {
        return { folder: { id: renamedTo, name: renamedTo }, previous };
      }
    }
    const listedNow = this.listedMailbox(after, renamedTo) ?? renamedTo;
    const renamed = after.folders.find((candidate) => candidate.id === listedNow) ?? { id: listedNow, name: listedNow };
    return { folder: renamed, previous };
  }

  async listLabels(): Promise<Label[]> {
    throw new EmailError('unsupported_capability', 'IMAP accounts do not support labels');
  }

  protected rolePath(role: FolderRole, folders: ResolvedFolders): string | undefined {
    // A requested name such as "constructor" must not read an inherited property as a role path.
    return Object.hasOwn(folders.paths, role) ? folders.paths[role] : undefined;
  }

  protected allMailPaths(folders: ResolvedFolders): string[] {
    if (folders.paths.all) return [folders.paths.all];
    return folders.allMailPaths;
  }

  protected requireRole(role: 'drafts' | 'sent' | 'trash' | 'archive'): string {
    const path = this.resolved?.paths[role];
    if (path) return path;
    throw new EmailError(
      'unsupported_capability',
      `This account has no resolved ${role} folder. Run "fluxmail accounts configure ${this.options.accountId} --${role}-folder <path>".`,
    );
  }
}
