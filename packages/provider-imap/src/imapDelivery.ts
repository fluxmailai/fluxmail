import { createHash, randomBytes } from 'node:crypto';
import { ImapFlow } from 'imapflow';
import PostalMime from 'postal-mime';
import {
  beforeSending,
  EmailError,
  isEmailError,
  replySubject,
  bufferStream,
  markUnsent,
  messageWithAttachment,
  readAttachmentStream,
  statedLengthStream,
  type DraftAttachmentUpload,
  type DraftInput,
  type EmailAddress,
  type Message,
  type SendResult,
} from '@fluxmail/core';
import { mapImapError } from './errors.js';
import { composeMessage, deliveryStream, type ThreadingHeaders } from './mime.js';
import type { ImapMessageLocation } from './types.js';
import { POSTAL_OPTIONS } from './limits.js';
import { imapStep } from './imapConnection.js';
import { type ParsedHeaders, threadId, locationId, postalAddresses } from './imapMessages.js';
import { ImapThreads } from './imapThreads.js';

function recipients(input: DraftInput): string[] {
  return [...(input.to ?? []), ...(input.cc ?? []), ...(input.bcc ?? [])].map((value) => value.email);
}

/** A draft the server saved, whose copy Fluxmail can't read back because the server's reply for it is invalid. */
class UnreadableSavedDraftError extends EmailError {
  constructor(draftId: string | undefined) {
    super(
      'provider_unavailable',
      "The draft was saved, but Fluxmail couldn't read it back. The mail server's reply for it was invalid.",
      { draftSaved: true, ...(draftId ? { draftId } : {}) },
      { provider: 'imap', phase: 'fetch', reason: 'message_unreadable' },
    );
  }
}

/** Saves drafts and sends mail over SMTP. */
export abstract class ImapDelivery extends ImapThreads {
  private async threadingFor(input: DraftInput): Promise<{ input: DraftInput; headers?: ThreadingHeaders }> {
    if (!input.replyToMessageId) return { input };
    const original = await this.fetchMessage(input.replyToMessageId, false, true);
    const header = (name: string) =>
      Object.entries(original.headers ?? {}).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
    const messageId = header('Message-ID');
    const oldReferences = header('References');
    const references = [oldReferences, messageId].filter(Boolean).join(' ');
    return {
      input: { ...input, subject: input.subject ?? replySubject(original.subject), replyToMessageId: undefined },
      headers: {
        ...(messageId ? { inReplyTo: messageId } : {}),
        ...(references ? { references } : {}),
      },
    };
  }

  private async compose(input: DraftInput, existingThreading?: ThreadingHeaders): Promise<Buffer> {
    const resolved = input.replyToMessageId ? await this.threadingFor(input) : { input, headers: existingThreading };
    return composeMessage(resolved.input, this.sender(resolved.input.from), resolved.headers);
  }

  /** The From address and name a message from this sender carries. */
  private sender(from?: string): EmailAddress {
    return from
      ? (this.options.resolveSender?.(from) ?? { email: from })
      : { ...(this.options.displayName ? { name: this.options.displayName } : {}), email: this.options.email };
  }

  async senderName(from?: string): Promise<string | undefined> {
    return this.sender(from).name;
  }

  private async appendedLocation(
    path: string,
    result: false | { uid?: number; uidValidity?: bigint },
    messageId: string | undefined,
    kind: string,
  ): Promise<{ uid: number; uidValidity: string }> {
    if (result && result.uid && result.uidValidity) {
      return { uid: result.uid, uidValidity: result.uidValidity.toString() };
    }
    if (messageId) {
      const found = await this.withMailbox(path, async (client, uidValidity) => {
        const matches = await client.search({ header: { 'Message-ID': messageId } }, { uid: true });
        const uid = Math.max(...(matches || []));
        return Number.isFinite(uid) ? { uid, uidValidity } : undefined;
      });
      if (found) return found;
    }
    throw new EmailError('provider_unavailable', `The IMAP server did not return or expose an ID for the ${kind}`);
  }

  /** Saves a draft to the Drafts folder and stores its location. */
  private async appendDraft(raw: Buffer, draftId: string, existingId?: string): Promise<ImapMessageLocation> {
    await this.refreshFolders();
    const path = this.requireRole('drafts');
    const parsed = await PostalMime.parse(raw, POSTAL_OPTIONS);
    const client = await this.client();
    let result: Awaited<ReturnType<ImapFlow['append']>>;
    try {
      result = await this.unlockedChange(() => client.append(path, raw, ['\\Draft']));
    } catch (error) {
      throw mapImapError(error);
    }
    const appended = await this.appendedLocation(path, result, parsed.messageId, 'saved draft');
    const location: ImapMessageLocation = {
      id: existingId ?? locationId('im', this.options.accountId, path, appended.uidValidity, appended.uid),
      accountId: this.options.accountId,
      mailboxPath: path,
      uidValidity: appended.uidValidity,
      uid: appended.uid,
      ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
      ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo } : {}),
      ...(parsed.references ? { references: parsed.references.match(/<[^>]+>/g) ?? [] } : {}),
      threadId: threadId(
        {
          messageId: parsed.messageId,
          inReplyTo: parsed.inReplyTo,
          references: parsed.references?.match(/<[^>]+>/g) ?? [],
        },
        draftId,
      ),
      draftId,
      date: parsed.date ?? new Date().toISOString(),
    };
    await this.options.store.save(location);
    return location;
  }

  async createDraft(input: DraftInput): Promise<Message> {
    const location = await this.appendDraft(await this.compose(input), `draft_${randomBytes(9).toString('base64url')}`);
    return this.readSavedDraft(location);
  }

  /**
   * Read back a draft the server has saved, so a failed read doesn't look like a failed save. The error names the
   * saved draft, so a caller that needs only its ID, such as a scheduled send, can use it instead of saving it again.
   */
  private async readSavedDraft(location: ImapMessageLocation): Promise<Message> {
    try {
      return await this.fetchLocation(location, true);
    } catch (error) {
      if (!isEmailError(error)) throw error;
      if (error.failure?.reason === 'message_unreadable') throw new UnreadableSavedDraftError(location.draftId);
      const saved = new EmailError(
        error.code,
        error.message,
        { ...error.data, draftSaved: true, ...(location.draftId ? { draftId: location.draftId } : {}) },
        error.failure,
      );
      saved.cause = error;
      throw saved;
    }
  }

  async getDraft(draftId: string): Promise<Message> {
    const location = await this.options.store.findByDraftId(draftId);
    if (!location) throw new EmailError('not_found', `No draft with id "${draftId}"`);
    return this.fetchLocation(location, true);
  }

  async updateDraft(draftId: string, input: DraftInput): Promise<Message> {
    const location = await this.options.store.findByDraftId(draftId);
    if (!location) throw new EmailError('not_found', `No draft with id "${draftId}"`);
    const current = input.from === undefined ? await this.fetchLocation(location, true) : undefined;
    // Delete the copy that is there now, which another mail app may have replaced.
    const currentUid = current
      ? (await this.options.store.findById(location.id))?.uid
      : await this.withCurrentMailbox(
          location.mailboxPath,
          async (client, uidValidity) => (await this.currentLocation(client, location, uidValidity))?.uid,
        );
    if (currentUid === undefined) throw new EmailError('not_found', `No draft with id "${draftId}"`);
    const replacementInput =
      input.from === undefined && current?.from?.email ? { ...input, from: current.from.email } : input;
    const raw = await this.compose(replacementInput, {
      ...(location.inReplyTo ? { inReplyTo: location.inReplyTo } : {}),
      ...(location.references?.length ? { references: location.references.join(' ') } : {}),
    });
    return this.replaceDraftCopy(location, currentUid, raw);
  }

  /** Saves a new copy of a draft under the same draft ID and deletes the copy it replaces. */
  private async replaceDraftCopy(location: ImapMessageLocation, currentUid: number, raw: Buffer): Promise<Message> {
    const replacement = await this.appendDraft(raw, location.draftId!, location.id);
    // Delete the old copy before reading the new one, so a failed read leaves
    // one draft. Another mail app may have saved the old copy again since it
    // was read, and those copies share its Message-ID.
    const messageId = location.messageId;
    await this.withMailbox(location.mailboxPath, async (client) => {
      const stale = new Set([currentUid]);
      if (messageId) {
        // The new copy is already saved. When this search is refused, only the copy that was read is deleted.
        const copies = await imapStep('search', () =>
          client.search({ header: { 'Message-ID': messageId } }, { uid: true }),
        );
        for (const uid of copies || []) stale.add(uid);
      }
      stale.delete(replacement.uid);
      await client.messageDelete([...stale].join(','), { uid: true });
    });
    return this.readSavedDraft(replacement);
  }

  /**
   * Adds a file to a saved draft. IMAP can't change a stored message, so the draft is saved again with one more
   * MIME part and the old copy is deleted. The draft keeps its ID, headers and other parts.
   */
  async addDraftAttachment(draftId: string, attachment: DraftAttachmentUpload): Promise<Message> {
    // APPEND sends the message's size first, so the new copy is built in full anyway. The file is read before the
    // folder is locked, so a stream from this provider's own connection, which holds its folder until it is read,
    // can't wait on that lock.
    const file = await readAttachmentStream(statedLengthStream(attachment.content, attachment.byteLength));
    const stored = await this.options.store.findByDraftId(draftId);
    if (!stored) throw new EmailError('not_found', `No draft with id "${draftId}"`);
    const current = await this.withCurrentMailbox(stored.mailboxPath, (client, uidValidity) =>
      this.fetchCurrent(client, stored, uidValidity, (uid) => client.fetchOne(uid, { source: true }, { uid: true })),
    );
    if (!current?.fetched.source) throw new EmailError('not_found', `No draft with id "${draftId}"`);
    const chunks: Uint8Array[] = [];
    for await (const chunk of messageWithAttachment(current.fetched.source, {
      ...attachment,
      content: bufferStream(file),
    }))
      chunks.push(chunk);
    return this.replaceDraftCopy(current.location, current.location.uid, Buffer.concat(chunks));
  }

  async deleteDraft(draftId: string): Promise<void> {
    const location = await this.options.store.findByDraftId(draftId);
    if (!location) throw new EmailError('not_found', `No draft with id "${draftId}"`);
    const deleted = await this.withCurrentMailbox(location.mailboxPath, async (client, uidValidity) => {
      const current = await this.currentLocation(client, location, uidValidity);
      // Nothing is left to delete when another mail app already deleted it,
      // and fetchCurrent has already forgotten it.
      if (current) await client.messageDelete(current.uid, { uid: true });
      return current !== undefined;
    });
    if (deleted) await this.options.store.remove(location.id);
  }

  private async deliver(raw: Buffer, envelopeRecipients: string[], envelopeFrom: string): Promise<string> {
    if (!envelopeRecipients.length) throw new EmailError('invalid_request', 'Cannot send a message with no recipients');
    let read = false;
    try {
      this.smtp ??= this.buildSmtp();
      const info = await this.smtp.sendMail({
        envelope: { from: envelopeFrom, to: envelopeRecipients },
        raw: deliveryStream(raw, () => {
          read = true;
        }),
      });
      return info.messageId || `smtp_${randomBytes(9).toString('base64url')}`;
    } catch (error) {
      const failure = mapImapError(error, 'smtp', this.options.credentials.smtp.security === 'tls');
      // Nodemailer reads the message only after it has connected and signed in. Its error codes can't tell a
      // connection that never opened from one lost after the message went out.
      throw read ? failure : markUnsent(failure);
    }
  }

  private async appendSent(raw: Buffer): Promise<ImapMessageLocation | undefined> {
    if (!this.options.credentials.saveSent) return undefined;
    await this.refreshFolders();
    const path = this.resolved?.paths.sent;
    if (!path) return undefined;
    const parsed = await PostalMime.parse(raw, POSTAL_OPTIONS);
    const client = await this.client();
    const result = await this.unlockedChange(() => client.append(path, raw, ['\\Seen']));
    const appended = await this.appendedLocation(path, result, parsed.messageId, 'Sent copy');
    const headers: ParsedHeaders = {
      ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
      ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo } : {}),
      references: parsed.references?.match(/<[^>]+>/g) ?? [],
    };
    const location: ImapMessageLocation = {
      id: locationId('im', this.options.accountId, path, appended.uidValidity, appended.uid),
      accountId: this.options.accountId,
      mailboxPath: path,
      uidValidity: appended.uidValidity,
      uid: appended.uid,
      ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
      ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo } : {}),
      ...(headers.references.length ? { references: headers.references } : {}),
      threadId: threadId(headers, parsed.messageId ?? String(appended.uid)),
      date: parsed.date ?? new Date().toISOString(),
    };
    await this.options.store.save(location);
    return location;
  }

  private async moveDraftToSent(location: ImapMessageLocation): Promise<ImapMessageLocation | undefined> {
    await this.refreshFolders();
    const destination = this.resolved?.paths.sent;
    if (!destination) return undefined;
    const moved = await this.withMailbox(location.mailboxPath, (client) =>
      client.messageMove(location.uid, destination, { uid: true }),
    );
    const mappedUid = moved && moved.uidMap?.get(location.uid);
    const target =
      moved && mappedUid && moved.uidValidity
        ? { uid: mappedUid, uidValidity: moved.uidValidity.toString() }
        : await this.appendedLocation(destination, false, location.messageId, 'moved Sent copy');
    await this.withMailbox(destination, async (client, uidValidity) => {
      if (uidValidity !== target.uidValidity) {
        throw new EmailError('provider_unavailable', 'The Sent folder changed while the draft was being moved');
      }
      await client.messageFlagsRemove(target.uid, ['\\Draft'], { uid: true });
      await client.messageFlagsAdd(target.uid, ['\\Seen'], { uid: true });
    });
    const { draftId: _draftId, ...withoutDraft } = location;
    const sent = {
      ...withoutDraft,
      mailboxPath: destination,
      uidValidity: target.uidValidity,
      uid: target.uid,
    };
    await this.options.store.save(sent);
    return sent;
  }

  /** The message to deliver and its envelope, read from a saved draft or composed. Nothing is sent yet. */
  private async outgoing(input: DraftInput | { draftId: string }): Promise<{
    raw: Buffer;
    envelopeRecipients: string[];
    envelopeFrom: string;
    draftLocation?: ImapMessageLocation;
  }> {
    if ('draftId' in input) {
      const stored = await this.options.store.findByDraftId(input.draftId);
      if (!stored) throw new EmailError('not_found', `No draft with id "${input.draftId}"`);
      const current = await this.withCurrentMailbox(stored.mailboxPath, (client, uidValidity) =>
        this.fetchCurrent(client, stored, uidValidity, (uid) => client.fetchOne(uid, { source: true }, { uid: true })),
      );
      if (!current?.fetched.source) throw new EmailError('not_found', `No draft with id "${input.draftId}"`);
      const raw = current.fetched.source;
      const parsed = await PostalMime.parse(raw, POSTAL_OPTIONS);
      return {
        raw,
        envelopeRecipients: [
          ...postalAddresses(parsed.to),
          ...postalAddresses(parsed.cc),
          ...postalAddresses(parsed.bcc),
        ].map((value) => value.email),
        envelopeFrom: postalAddresses(parsed.from)[0]?.email ?? this.options.email,
        draftLocation: current.location,
      };
    }
    return {
      raw: await this.compose(input),
      envelopeRecipients: recipients(input),
      envelopeFrom: input.from ?? this.options.email,
    };
  }

  async send(input: DraftInput | { draftId: string }): Promise<SendResult> {
    const { raw, envelopeRecipients, envelopeFrom, draftLocation } = await beforeSending(() => this.outgoing(input));
    const deliveryId = await this.deliver(raw, envelopeRecipients, envelopeFrom);
    const warnings: string[] = [];
    let sent: ImapMessageLocation | undefined;
    if (draftLocation && this.options.credentials.saveSent) {
      try {
        sent = await this.moveDraftToSent(draftLocation);
        if (!sent) {
          warnings.push('Message delivered, but no Sent folder is configured, so Fluxmail could not save a copy.');
          await this.withMailbox(draftLocation.mailboxPath, async (client) => {
            await client.messageDelete(draftLocation.uid, { uid: true });
          });
          await this.options.store.remove(draftLocation.id);
        }
      } catch (error) {
        warnings.push(
          `Message delivered, but Fluxmail could not move the draft to Sent: ${mapImapError(error).message}`,
        );
      }
    } else {
      try {
        sent = await this.appendSent(raw);
        if (this.options.credentials.saveSent && !sent) {
          warnings.push('Message delivered, but no Sent folder is configured, so Fluxmail could not save a copy.');
        }
      } catch (error) {
        warnings.push(`Message delivered, but Fluxmail could not save the Sent copy: ${mapImapError(error).message}`);
      }
      if (draftLocation) {
        try {
          await this.withMailbox(draftLocation.mailboxPath, async (client) => {
            await client.messageDelete(draftLocation.uid, { uid: true });
          });
          await this.options.store.remove(draftLocation.id);
        } catch (error) {
          warnings.push(`Message delivered, but Fluxmail could not remove the draft: ${mapImapError(error).message}`);
        }
      }
    }
    return {
      id: sent?.id ?? deliveryId,
      threadId: sent?.threadId ?? `ith_${createHash('sha256').update(deliveryId).digest('hex').slice(0, 24)}`,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  async findRepliedMessage(draftId: string): Promise<string | undefined> {
    const draft = await this.options.store.findByDraftId(draftId);
    if (!draft?.inReplyTo) return undefined;
    await this.refreshFolders();
    const own = new Set([this.resolved?.paths.sent, this.resolved?.paths.drafts]);
    // The original is stored under the thread its own headers start, which is usually the draft's too.
    for (const threadId of new Set([draft.threadId, draft.references?.[0], draft.inReplyTo])) {
      if (!threadId) continue;
      const copies = (await this.options.store.listByThreadId(threadId)).filter(
        (location) => !location.draftId && location.messageId === draft.inReplyTo,
      );
      // A message the user sent to themselves has a Sent copy too; the received copy is the one replied to.
      const original = copies.find((location) => !own.has(location.mailboxPath)) ?? copies[0];
      if (original) return original.id;
    }
    return undefined;
  }

  async markReplied(messageId: string, action: 'reply' | 'forward'): Promise<void> {
    const location = await this.options.store.findById(messageId);
    if (!location) return;
    await this.withCurrentMailbox(location.mailboxPath, async (client, uidValidity) => {
      const current = await this.currentLocation(client, location, uidValidity);
      if (current)
        await client.messageFlagsAdd(current.uid, [action === 'reply' ? '\\Answered' : '$Forwarded'], { uid: true });
    });
  }
}
