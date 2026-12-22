import { ImapFlow, type FetchMessageObject, type MessageStructureObject } from 'imapflow';
import PostalMime from 'postal-mime';
import {
  EmailError,
  bufferStream,
  limitAttachmentStream,
  type AttachmentMeta,
  type AttachmentStream,
  type GetAttachmentStreamOpts,
  type Capabilities,
  type EmailProvider,
  type FolderRole,
  type GetAttachmentOpts,
  type ModifyAction,
} from '@fluxmail/core';
import { decodePartTransfer, downloadPart, encodedLimit, inspectStructure, misreportedPartHeader } from './body.js';
import { isDroppedConnection, mapImapError } from './errors.js';
import { findMailboxPath } from './folders.js';
import type { ImapMessageLocation } from './types.js';
import { POSTAL_OPTIONS } from './limits.js';
import { attachmentDisposition } from './imapMessages.js';
import { ImapDelivery } from './imapDelivery.js';
import type { SearchRefusedError } from './searchWindows.js';

function findStructurePart(
  structure: MessageStructureObject | undefined,
  partId: string,
): MessageStructureObject | undefined {
  if (!structure) return undefined;
  const visit = (node: MessageStructureObject): MessageStructureObject | undefined => {
    const part = node.part ?? (node === structure && !node.childNodes?.length ? '1' : undefined);
    if (part === partId) return node;
    for (const child of node.childNodes ?? []) {
      const found = visit(child);
      if (found) return found;
    }
    return undefined;
  };
  return visit(structure);
}

function isDecodedBodyStructureSize(node: MessageStructureObject | undefined): boolean {
  const encoding = node?.encoding?.toLowerCase();
  return encoding === '7bit' || encoding === '8bit' || encoding === 'binary';
}

function assertAttachmentSize(sizeBytes: number, maxBytes: number | undefined): void {
  if (maxBytes !== undefined && sizeBytes > maxBytes) {
    throw new EmailError('invalid_request', 'Attachment is too large to return through MCP.', {
      sizeBytes,
      maxBytes,
    });
  }
}

export const IMAP_CAPABILITIES: Capabilities = {
  labels: false,
  serverThreads: false,
  serverSearch: 'basic',
  search: {
    filters: ['folder', 'text', 'from', 'to', 'subject', 'read', 'starred', 'hasAttachment', 'after', 'before'],
    folderRoles: {
      inbox: 'unknown',
      sent: 'unknown',
      drafts: 'unknown',
      archive: 'unknown',
      spam: 'unknown',
      trash: 'unknown',
      all: 'unknown',
    },
    nativeQuery: { syntax: 'gmail', availability: 'unknown' },
  },
  snippets: false,
  searchContext: true,
};

/**
 * A message's BODYSTRUCTURE for reading an attachment. A message whose BODYSTRUCTURE can't be parsed
 * comes back without one, so its attachments are read from the whole message instead of it looking deleted.
 */
async function fetchStructure(client: ImapFlow, uid: number): Promise<FetchMessageObject | false> {
  return (
    (await client.fetchOne(uid, { bodyStructure: true }, { uid: true })) ||
    (await client.fetchOne(uid, { uid: true }, { uid: true }))
  );
}

export { IMAP_PARSER_LIMITS, POSTAL_OPTIONS } from './limits.js';
export { smtpTransportOptions, type ImapProviderOptions } from './imapConnection.js';

export class ImapProvider extends ImapDelivery implements EmailProvider {
  get capabilities(): Capabilities {
    const folders = this.resolved;
    const gmailRaw = this.imap?.capabilities.has('X-GM-EXT-1');
    return {
      ...IMAP_CAPABILITIES,
      search: {
        ...IMAP_CAPABILITIES.search,
        folderRoles: {
          inbox: folders ? (folders.paths.inbox ? 'available' : 'unavailable') : 'unknown',
          sent: folders ? (folders.paths.sent ? 'available' : 'unavailable') : 'unknown',
          drafts: folders ? (folders.paths.drafts ? 'available' : 'unavailable') : 'unknown',
          archive: folders ? (folders.paths.archive ? 'available' : 'unavailable') : 'unknown',
          spam: folders ? (folders.paths.spam ? 'available' : 'unavailable') : 'unknown',
          trash: folders ? (folders.paths.trash ? 'available' : 'unavailable') : 'unknown',
          all: folders ? (this.allMailPaths(folders).length ? 'available' : 'unavailable') : 'unknown',
        },
        nativeQuery: {
          syntax: 'gmail',
          availability: gmailRaw === undefined ? 'unknown' : gmailRaw ? 'available' : 'unavailable',
          ...(!gmailRaw && gmailRaw !== undefined
            ? { unavailableReason: 'The IMAP server does not advertise X-GM-EXT-1.' }
            : {}),
        },
      },
    };
  }

  async close(): Promise<void> {
    const imap = this.imap;
    const connecting = this.connectingImap;
    this.imap = undefined;
    this.connectingImap = undefined;
    this.imapConnection = undefined;
    this.resolved = undefined;
    this.closes += 1;
    this.closeIdleSearch();
    if (connecting && connecting !== imap) connecting.close();
    if (imap && imap !== connecting) imap.close();
    this.smtp?.close();
    this.smtp = undefined;
  }

  async modify(ids: string[], action: ModifyAction): Promise<void> {
    if (typeof action === 'object' && ('addLabels' in action || 'removeLabels' in action)) {
      throw new EmailError('unsupported_capability', 'IMAP accounts do not support labels');
    }
    const locations = await Promise.all(ids.map((id) => this.options.store.findById(id)));
    if (locations.some((location) => !location))
      throw new EmailError('not_found', 'One or more messages no longer exist');
    const flagChange = ['markRead', 'markUnread', 'star', 'unstar'].includes(action as string);
    // A flag change names no folder, so the connection's recent listing will do.
    // A move, archive or trash acts on the listing, so it is taken now.
    const closes = this.closes;
    const reused = flagChange ? (await this.recentFolders()).reused : (await this.refreshFolders(), false);
    const groups = new Map<string, ImapMessageLocation[]>();
    for (const location of locations as ImapMessageLocation[]) {
      const group = groups.get(location.mailboxPath) ?? [];
      group.push(location);
      groups.set(location.mailboxPath, group);
    }
    const trashPath = this.resolved?.paths.trash;
    if (action === 'untrash') {
      if (!trashPath) this.requireRole('trash');
      if ([...groups.keys()].some((path) => path !== trashPath)) {
        throw new EmailError('invalid_request', 'The untrash action only accepts messages that are in Trash');
      }
    }
    if (action === 'archive' && trashPath && groups.has(trashPath)) {
      throw new EmailError('invalid_request', 'Use the untrash action before archiving a message from Trash');
    }
    let requestedMoveDestination: string | undefined;
    if (typeof action === 'object' && 'move' in action) {
      const roleDestination = this.resolved ? this.rolePath(action.move as FolderRole, this.resolved) : undefined;
      requestedMoveDestination = roleDestination ?? findMailboxPath(this.resolved?.selectablePaths ?? [], action.move);
      if (!requestedMoveDestination) throw new EmailError('not_found', `No folder named "${action.move}"`);
      const sourceIsTrash = trashPath !== undefined && groups.has(trashPath);
      const destinationIsProtected =
        requestedMoveDestination === this.resolved?.paths.archive || requestedMoveDestination === trashPath;
      if (sourceIsTrash || destinationIsProtected) {
        throw new EmailError(
          'invalid_request',
          'Use the archive, trash, or untrash action when moving messages through a protected folder',
        );
      }
    }
    // Resolve the destination before opening any folder, so a missing one fails without changes.
    let destination: string | undefined;
    if (action === 'archive') destination = this.requireRole('archive');
    else if (action === 'trash') destination = this.requireRole('trash');
    else if (action === 'untrash') {
      this.requireRole('trash');
      destination = this.resolved?.paths.inbox ?? 'INBOX';
    } else if (typeof action === 'object' && 'move' in action) destination = requestedMoveDestination!;
    else if (!flagChange && action !== 'delete')
      throw new EmailError('invalid_request', `Unsupported IMAP modify action: ${String(action)}`);
    try {
      await this.modifyGroups(groups, action, destination);
    } catch (error) {
      // Listing the folders would have found a connection the server dropped and replaced it. Setting a
      // flag twice changes nothing more, so the flag change runs again on a new connection.
      // close() discarded this provider, so it must not open a connection.
      if (!reused || this.closes !== closes || !isDroppedConnection(error)) throw error;
      await this.refreshFolders();
      await this.modifyGroups(groups, action, destination);
    }
  }

  private async modifyGroups(
    groups: Map<string, ImapMessageLocation[]>,
    action: ModifyAction,
    destination: string | undefined,
  ): Promise<void> {
    let moved = false;
    let refused: SearchRefusedError | undefined;
    for (const [path, stored] of groups) {
      try {
        const group = await this.changeGroup(path, stored, action, destination);
        if (group.changed && destination !== undefined) moved = true;
        refused ??= group.refused;
      } catch (error) {
        // The caller tries each message again after a not_found, which only holds before any mail moved: a
        // move without UIDPLUS forgets where the moved messages went, so they would come back not found.
        if (moved && error instanceof EmailError && error.code === 'not_found')
          throw new EmailError('provider_unavailable', error.message, undefined, error.failure);
        throw error;
      }
    }
    // A message the server refused to look for doesn't stop the change to the others.
    if (refused) throw refused;
  }

  private async changeGroup(
    path: string,
    stored: ImapMessageLocation[],
    action: ModifyAction,
    destination: string | undefined,
  ): Promise<{ changed: boolean; refused?: SearchRefusedError }> {
    return this.withCurrentMailbox(path, async (client, uidValidity) => {
      const { current, refused } = await this.currentLocations(client, stored, uidValidity);
      // Nothing is left to change for messages another mail app deleted.
      const changed = current.length > 0 && (await this.changeMessages(client, path, current, action, destination));
      return { changed, ...(refused ? { refused } : {}) };
    });
  }

  private async changeMessages(
    client: ImapFlow,
    path: string,
    group: ImapMessageLocation[],
    action: ModifyAction,
    destination: string | undefined,
  ): Promise<boolean> {
    const uids = group.map((location) => location.uid);
    if (action === 'markRead') await client.messageFlagsAdd(uids, ['\\Seen'], { uid: true });
    else if (action === 'markUnread') await client.messageFlagsRemove(uids, ['\\Seen'], { uid: true });
    else if (action === 'star') await client.messageFlagsAdd(uids, ['\\Flagged'], { uid: true });
    else if (action === 'unstar') await client.messageFlagsRemove(uids, ['\\Flagged'], { uid: true });
    else if (action === 'delete') {
      await client.messageDelete(uids, { uid: true });
      await Promise.all(group.map((location) => this.options.store.remove(location.id)));
    } else if (destination !== undefined) {
      if (destination === path) return false;
      const moved = await client.messageMove(uids, destination, { uid: true });
      if (moved && moved.uidMap && moved.uidValidity) {
        const uidValidity = moved.uidValidity.toString();
        await this.saveLocations(
          group.flatMap((location) => {
            const uid = moved.uidMap!.get(location.uid);
            return uid ? [{ ...location, mailboxPath: destination, uidValidity, uid }] : [];
          }),
        );
      } else {
        await Promise.all(group.map((location) => this.options.store.remove(location.id)));
      }
    }
    return true;
  }

  async getAttachment(
    messageId: string,
    attachmentId: string,
    opts: GetAttachmentOpts = {},
  ): Promise<{ meta: AttachmentMeta; content: Buffer }> {
    const location = await this.options.store.findById(messageId);
    if (!location) throw new EmailError('not_found', `No message with id "${messageId}"`);
    return this.withCurrentMailbox(location.mailboxPath, async (client, uidValidity) => {
      const result = await this.readCurrent(
        client,
        location,
        uidValidity,
        (uid) => fetchStructure(client, uid),
        (current) => this.readAttachment(client, current.location.uid, current.fetched, attachmentId, opts),
      );
      if (!result) throw new EmailError('not_found', `No message with id "${messageId}"`);
      return result;
    });
  }

  async getAttachmentStream(
    messageId: string,
    attachmentId: string,
    opts: GetAttachmentStreamOpts = {},
  ): Promise<AttachmentStream> {
    opts.signal?.throwIfAborted();
    const location = await this.options.store.findById(messageId);
    if (!location) throw new EmailError('not_found', `No message with id "${messageId}"`);
    let started = false;
    let resolveOpened!: (value: AttachmentStream) => void;
    let rejectOpened!: (error: unknown) => void;
    const opened = new Promise<AttachmentStream>((resolve, reject) => {
      resolveOpened = resolve;
      rejectOpened = reject;
    });
    // The folder stays locked, and its connection busy, until the caller finishes or cancels the stream.
    const held = this.withCurrentMailbox(location.mailboxPath, async (client, uidValidity) => {
      const result = await this.readCurrent(
        client,
        location,
        uidValidity,
        (uid) => fetchStructure(client, uid),
        (current) => this.openAttachment(client, current.location.uid, current.fetched, attachmentId, opts),
      );
      if (!result) throw new EmailError('not_found', `No message with id "${messageId}"`);
      started = true;
      resolveOpened(result.stream);
      await result.finished;
    });
    held.catch((error: unknown) => {
      if (!started) rejectOpened(error);
    });
    return opened;
  }

  /**
   * Starts one attachment's download. A part the server returns as stored streams as it arrives; one Fluxmail
   * must decode itself, and a raw- part parsed from the whole message, are read first.
   */
  private async openAttachment(
    client: ImapFlow,
    uid: number,
    fetched: FetchMessageObject,
    attachmentId: string,
    opts: GetAttachmentStreamOpts,
  ): Promise<{ stream: AttachmentStream; finished: Promise<void> }> {
    const canonicalAttachmentId = attachmentId.startsWith('part:') ? attachmentId : `part:${attachmentId}`;
    const mimePart = canonicalAttachmentId.slice('part:'.length);
    const meta = inspectStructure(fetched.bodyStructure).attachments.find((item) => item.id === canonicalAttachmentId);
    const structurePart = findStructurePart(fetched.bodyStructure, mimePart);
    if (meta && isDecodedBodyStructureSize(structurePart)) assertAttachmentSize(meta.sizeBytes, opts.maxBytes);
    const buffered = async () => {
      const read = await this.readAttachment(client, uid, fetched, attachmentId, opts);
      return {
        stream: { meta: read.meta, byteLength: read.content.length, content: bufferStream(read.content) },
        finished: Promise.resolve(),
      };
    };
    // A caller that stopped while it waited for the folder doesn't start a download.
    opts.signal?.throwIfAborted();
    if (!meta) return buffered();
    const downloaded = await downloadPart(client, uid, mimePart, { uid: true }, structurePart);
    if (structurePart && misreportedPartHeader(downloaded.meta, structurePart)) {
      downloaded.content.destroy();
      return buffered();
    }
    const source = downloaded.content;
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    const iterator = source[Symbol.asyncIterator]();
    const done = () => {
      opts.signal?.removeEventListener('abort', done);
      source.destroy();
      finish();
    };
    opts.signal?.addEventListener('abort', done, { once: true });
    if (opts.signal?.aborted) {
      done();
      throw opts.signal.reason;
    }
    const content = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await iterator.next();
          if (next.done) {
            done();
            controller.close();
            return;
          }
          const chunk = next.value as Buffer | Uint8Array;
          controller.enqueue(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        } catch (error) {
          done();
          controller.error(mapImapError(error));
        }
      },
      cancel() {
        done();
      },
    });
    // The structure gives the encoded size, so the decoded length is known only after the download.
    return { stream: { meta, content: limitAttachmentStream(content, opts.maxBytes) }, finished };
  }

  private async readAttachment(
    client: ImapFlow,
    uid: number,
    fetched: FetchMessageObject,
    attachmentId: string,
    opts: GetAttachmentOpts,
  ): Promise<{ meta: AttachmentMeta; content: Buffer }> {
    const canonicalAttachmentId = attachmentId.startsWith('part:') ? attachmentId : `part:${attachmentId}`;
    const mimePart = canonicalAttachmentId.slice('part:'.length);
    const meta = inspectStructure(fetched.bodyStructure).attachments.find((item) => item.id === canonicalAttachmentId);
    const structurePart = findStructurePart(fetched.bodyStructure, mimePart);
    if (meta && isDecodedBodyStructureSize(structurePart)) {
      assertAttachmentSize(meta.sizeBytes, opts.maxBytes);
    }
    if (!meta && attachmentId.startsWith('raw-')) {
      const index = Number(attachmentId.slice(4));
      const raw = await client.fetchOne(uid, { source: true }, { uid: true });
      if (!raw || !raw.source) throw new EmailError('not_found', `No attachment with id "${attachmentId}"`);
      const parsed = await PostalMime.parse(raw.source, POSTAL_OPTIONS);
      const attachment = parsed.attachments[index];
      if (!attachment) throw new EmailError('not_found', `No attachment with id "${attachmentId}"`);
      const content =
        typeof attachment.content === 'string'
          ? Buffer.from(attachment.content, attachment.encoding === 'base64' ? 'base64' : 'utf8')
          : attachment.content instanceof ArrayBuffer
            ? Buffer.from(attachment.content)
            : Buffer.from(attachment.content.buffer, attachment.content.byteOffset, attachment.content.byteLength);
      assertAttachmentSize(content.length, opts.maxBytes);
      return {
        meta: {
          id: attachmentId,
          filename: attachment.filename ?? 'attachment',
          mimeType: attachment.mimeType,
          sizeBytes: content.length,
          ...(attachment.contentId ? { contentId: attachment.contentId.replace(/^<|>$/g, '') } : {}),
          ...attachmentDisposition(attachment.disposition),
        },
        content,
      };
    }
    if (!meta) throw new EmailError('not_found', `No attachment with id "${attachmentId}"`);
    const downloaded = await downloadPart(client, uid, mimePart, { uid: true }, structurePart);
    // Fluxmail decodes the part itself when the server returned the wrong MIME
    // header for it, so the limit then applies to the decoded bytes.
    const encoded = structurePart && misreportedPartHeader(downloaded.meta, structurePart) ? structurePart : undefined;
    const limit = opts.maxBytes;
    const maxBytes = limit !== undefined && encoded ? encodedLimit(encoded.encoding?.toLowerCase(), limit) : limit;
    const decode = (raw: Buffer, complete: boolean) => (encoded ? decodePartTransfer(raw, encoded, complete) : raw);
    const chunks: Buffer[] = [];
    let sizeBytes = 0;
    for await (const chunk of downloaded.content) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      sizeBytes += bytes.length;
      chunks.push(bytes);
      if (limit !== undefined && maxBytes !== undefined && sizeBytes > maxBytes) {
        downloaded.content.destroy();
        // Past the encoded limit the decoded part is over the limit too. Report
        // the decoded bytes read so far.
        const decoded = decode(Buffer.concat(chunks, sizeBytes), false).length;
        assertAttachmentSize(Math.max(decoded, limit + 1), limit);
      }
    }
    const content = decode(Buffer.concat(chunks, sizeBytes), true);
    assertAttachmentSize(content.length, limit);
    return { meta, content };
  }
}
