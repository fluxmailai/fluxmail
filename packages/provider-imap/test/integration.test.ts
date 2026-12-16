import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readAttachmentStream } from '@fluxmail/core';
import { downloadListBody, inspectStructure } from '../src/body.js';
import { greenMailAccount, host, MemoryStore, overrides, waitForMessage } from './greenmail.js';

const { address, credentials, makeProvider, adminClient, prepare } = greenMailAccount('test1', 'pwd1');

it('reports labels as unsupported without connecting to the server', async () => {
  await expect(makeProvider().listLabels()).rejects.toMatchObject({ code: 'unsupported_capability' });
});

describe.skipIf(!host)('GreenMail integration', () => {
  const store = new MemoryStore();
  const provider = makeProvider(store);

  beforeAll(() => prepare(provider), 15_000);

  afterAll(async () => {
    await provider.close();
  });

  it('resolves configured folders and reports their provenance', async () => {
    const listed = await provider.listFolders();
    for (const [role, path] of Object.entries(overrides)) {
      expect(listed.find((folder) => folder.id === path)).toMatchObject({ role, roleSource: 'user' });
    }
    // GreenMail has no LIST-STATUS, so each count comes from its own STATUS.
    expect(listed.find((folder) => folder.id === 'INBOX')).toMatchObject({ unreadCount: expect.any(Number) });
  });

  it('delivers through SMTP, saves Sent, and keeps Bcc out of the delivered copy', async () => {
    const subject = 'GreenMail delivery and Bcc';
    const sent = await provider.send({
      to: [{ email: address }],
      bcc: [{ email: 'hidden@localhost' }],
      subject,
      body: { text: 'message body' },
    });
    expect(sent.warnings).toBeUndefined();

    const inbox = await waitForMessage(provider, 'inbox', subject);
    const sentCopy = await waitForMessage(provider, 'sent', subject);
    const delivered = await provider.getMessage(inbox.id);
    expect(delivered).toMatchObject({ body: { text: 'message body' } });
    expect(delivered).not.toHaveProperty('bcc');
    await expect(provider.getMessage(sentCopy.id)).resolves.toMatchObject({
      body: { text: 'message body' },
      bcc: [{ email: 'hidden@localhost' }],
    });
  }, 15_000);

  it('reads batched previews that match a download per message', async () => {
    const subject = `Batched preview ${Date.now().toString(36)}`;
    const headers = (index: number, contentType: string, encoding?: string) =>
      [
        'From: Sender <sender@example.com>',
        `To: ${address}`,
        `Subject: ${subject} ${index}`,
        `Message-ID: <batched-preview-${index}@example.com>`,
        'MIME-Version: 1.0',
        `Content-Type: ${contentType}`,
        ...(encoding ? [`Content-Transfer-Encoding: ${encoding}`] : []),
      ].join('\r\n');
    const base64 = (text: string) =>
      Buffer.from(text)
        .toString('base64')
        .replace(/(.{76})/g, '$1\r\n');
    const raw = [
      `${headers(1, 'text/plain; charset=utf-8', '7bit')}\r\n\r\nPlain   seven-bit\r\nbody.`,
      `${headers(2, 'text/plain; charset=utf-8', 'quoted-printable')}\r\n\r\nCaf=C3=A9 au lait with a soft =\r\nbreak.`,
      `${headers(3, 'multipart/alternative; boundary="b3"')}\r\n\r\n--b3\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nAlternative =E2=9C=93 text\r\n--b3\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64('<p>Alternative HTML</p>')}\r\n--b3--`,
      `${headers(4, 'text/html; charset=utf-8', 'base64')}\r\n\r\n${base64('<style>p{}</style><p>Only&nbsp;<b>HTML</b></p>')}`,
      `${headers(5, 'text/plain; charset=iso-8859-1', '8bit')}\r\n\r\n`,
      `${headers(6, 'text/plain; charset=utf-8; format=flowed; delsp=yes', '7bit')}\r\n\r\nFlowed lin \r\nes join.`,
      `${headers(7, 'multipart/mixed; boundary="b7"')}\r\n\r\n--b7\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nWith an attachment\r\n--b7\r\nContent-Type: application/pdf; name="a.pdf"\r\nContent-Disposition: attachment; filename="a.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64('%PDF-1.4')}\r\n--b7--`,
      `${headers(8, 'text/plain; charset=utf-8', 'base64')}\r\n\r\n${base64(`Long ${'é'.repeat(12_000)}`)}`,
      `${headers(10, 'text/plain; charset=utf-8; format=flowed; delsp=yes', '7bit')}\r\n\r\nOn Monday, Bob wrote:\r\n> Hello wor \r\n> ld\r\n>  stuffed\r\n-- \r\nSignature`,
      `${headers(9, 'multipart/mixed; boundary="b9"')}\r\n\r\n--b9\r\nContent-Type: image/png\r\nContent-Disposition: attachment; filename="a.png"\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64('png')}\r\n--b9--`,
    ];
    const client = await adminClient();
    try {
      for (const [index, message] of raw.entries()) {
        const bytes = Buffer.from(message, 'latin1');
        // The iso-8859-1 body is written as raw bytes.
        await client.append(
          'INBOX',
          index === 4 ? Buffer.concat([bytes, Buffer.from([0x63, 0x61, 0x66, 0xe9])]) : bytes,
        );
      }
      const page = await provider.listMessages({ folder: 'inbox', subject }, { pageSize: 25, includeSnippet: true });
      expect(page.items).toHaveLength(raw.length);
      expect(page.diagnostics).toBeUndefined();

      const lock = await client.getMailboxLock('INBOX');
      try {
        for (const item of page.items) {
          const location = await store.findById(item.id);
          const fetched = await client.fetchOne(String(location!.uid), { bodyStructure: true }, { uid: true });
          const expected = await downloadListBody(client, location!.uid, inspectStructure(fetched!.bodyStructure), {
            snippet: true,
          });
          expect({ subject: item.subject, snippet: item.snippet }).toEqual({
            subject: item.subject,
            snippet: expected.snippet,
          });
        }
      } finally {
        lock.release();
      }
      const snippets = Object.fromEntries(
        page.items.map((item) => [item.subject.slice(subject.length + 1), item.snippet]),
      );
      expect(snippets).toMatchObject({
        '1': 'Plain seven-bit body.',
        '2': 'Café au lait with a soft break.',
        '3': 'Alternative ✓ text',
        '4': 'Only HTML',
        '5': 'café',
        '6': 'Flowed lines join.',
        '7': 'With an attachment',
      });
      expect(snippets['8']).toMatch(/^Long é+$/);
      expect(snippets['9']).toBeUndefined();
    } finally {
      await client.logout();
    }
  });

  it('reads multipart bodies and downloads attachment parts', async () => {
    const subject = 'GreenMail multipart attachment';
    await provider.send({
      to: [{ email: address }],
      subject,
      body: { text: 'plain version', html: '<p>html version</p>' },
      attachments: [
        {
          filename: 'hello.txt',
          mimeType: 'text/plain',
          content: Buffer.from('attachment bytes').toString('base64'),
        },
      ],
    });
    const listed = await waitForMessage(provider, 'inbox', subject);
    await expect(provider.listMessages({ folder: 'inbox', subject, hasAttachment: true })).resolves.toMatchObject({
      items: [expect.objectContaining({ id: listed.id })],
    });
    const message = await provider.getMessage(listed.id);
    expect(message.body).toMatchObject({ text: 'plain version', html: '<p>html version</p>' });
    expect(message.attachments).toHaveLength(1);
    const downloaded = await provider.getAttachment(message.id, message.attachments![0]!.id);
    expect(downloaded.meta).toMatchObject({ filename: 'hello.txt', mimeType: 'text/plain' });
    expect(downloaded.content.toString()).toBe('attachment bytes');
  });

  it('decodes text and attachment parts nested in multipart parts', async () => {
    // GreenMail answers BODY[1.1.2.MIME] and BODY[1.2.MIME] here with the
    // parent's multipart header, so the provider decodes these parts with the
    // body structure.
    const subject = 'GreenMail nested related';
    const base64 = (text: string) => Buffer.from(text).toString('base64');
    const raw = [
      'From: Sender <sender@example.com>',
      `To: ${address}`,
      `Subject: ${subject}`,
      'Message-ID: <greenmail-nested-related@example.com>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="mix"',
      '',
      '--mix',
      'Content-Type: multipart/related; boundary="rel"',
      '',
      '--rel',
      'Content-Type: multipart/alternative; boundary="alt"',
      '',
      '--alt',
      'Content-Type: text/plain; charset=iso-8859-1',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Nested plain caf=E9, see ?page=3D4',
      '--alt',
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      base64('<p>Nested HTML \u2713 <img src="cid:logo"></p>'),
      '--alt--',
      '--rel',
      'Content-Type: image/png',
      'Content-Transfer-Encoding: base64',
      'Content-ID: <logo>',
      'Content-Disposition: inline',
      '',
      base64('png bytes'),
      '--rel--',
      '--mix--',
      '',
    ].join('\r\n');
    const client = await adminClient();
    try {
      await client.append('INBOX', raw);
    } finally {
      await client.logout();
    }
    const listed = await waitForMessage(provider, 'inbox', subject);
    const message = await provider.getMessage(listed.id);
    expect(message.body).toEqual({
      text: 'Nested plain caf\u00e9, see ?page=4',
      html: '<p>Nested HTML \u2713 <img src="cid:logo"></p>',
    });
    expect(message.attachments).toMatchObject([{ id: 'part:1.2', mimeType: 'image/png', contentId: 'logo' }]);
    const attachment = await provider.getAttachment(message.id, 'part:1.2');
    expect(attachment.content.toString()).toBe('png bytes');
  });

  it('paginates deterministically and rejects a token for a different query', async () => {
    for (const suffix of ['one', 'two', 'three']) {
      await provider.send({
        to: [{ email: address }],
        subject: `GreenMail pagination ${suffix}`,
        body: { text: suffix },
      });
    }
    const first = await provider.listMessages({ folder: 'inbox', subject: 'GreenMail pagination' }, { pageSize: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.nextPageToken).toBeTruthy();
    const second = await provider.listMessages(
      { folder: 'inbox', subject: 'GreenMail pagination' },
      { pageSize: 2, pageToken: first.nextPageToken },
    );
    expect(second.items).toHaveLength(1);
    expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(3);
    await expect(
      provider.listMessages({ folder: 'inbox', subject: 'another query' }, { pageToken: first.nextPageToken }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('creates, updates, reads, deletes, and sends drafts', async () => {
    const draft = await provider.createDraft({
      to: [{ email: address }],
      subject: 'GreenMail original draft',
      body: { text: 'first body' },
    });
    expect(draft).toMatchObject({ folder: { role: 'drafts' }, flags: { draft: true } });
    const updated = await provider.updateDraft(draft.draftId!, {
      to: [{ email: address }],
      subject: 'GreenMail updated draft',
      body: { text: 'second body' },
    });
    expect(updated).toMatchObject({ id: draft.id, draftId: draft.draftId, body: { text: 'second body' } });
    await expect(provider.getDraft(draft.draftId!)).resolves.toMatchObject({ subject: 'GreenMail updated draft' });
    const sent = await provider.send({ draftId: draft.draftId! });
    expect(sent.warnings).toBeUndefined();
    await expect(provider.getDraft(draft.draftId!)).rejects.toMatchObject({ code: 'not_found' });
    await expect(provider.getMessage(draft.id)).resolves.toMatchObject({
      folder: { role: 'sent' },
      flags: { draft: false, read: true },
    });

    const disposable = await provider.createDraft({ subject: 'GreenMail deleted draft', body: { text: 'delete' } });
    await provider.deleteDraft(disposable.draftId!);
    await expect(provider.getDraft(disposable.draftId!)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('adds an uploaded file to a draft and keeps its ID, body and attachments', async () => {
    const draft = await provider.createDraft({
      to: [{ email: address }],
      subject: 'GreenMail draft upload',
      body: { text: 'Contract attached.', html: '<p>Contract attached.</p>' },
      attachments: [
        { filename: 'notes.txt', mimeType: 'text/plain', content: Buffer.from('notes').toString('base64') },
      ],
    });
    const file = Buffer.from(Array.from({ length: 300_000 }, (_, index) => (index * 31) % 256));
    const updated = await provider.addDraftAttachment(draft.draftId!, {
      filename: 'contract.pdf',
      mimeType: 'application/pdf',
      byteLength: file.length,
      content: new Blob([file]).stream(),
    });
    expect(updated).toMatchObject({
      id: draft.id,
      draftId: draft.draftId,
      subject: 'GreenMail draft upload',
      body: { text: 'Contract attached.', html: '<p>Contract attached.</p>' },
    });
    expect(updated.attachments?.map((item) => item.filename)).toEqual(['notes.txt', 'contract.pdf']);
    const added = updated.attachments!.find((item) => item.filename === 'contract.pdf')!;
    const opened = await provider.getAttachmentStream(updated.id, added.id);
    expect(opened.meta).toMatchObject({ filename: 'contract.pdf', mimeType: 'application/pdf' });
    expect((await readAttachmentStream(opened.content)).equals(file)).toBe(true);
    // One copy of the draft is left in Drafts.
    const drafts = await provider.listMessages({ folder: 'drafts', subject: 'GreenMail draft upload' });
    expect(drafts.items.map((item) => item.id)).toEqual([draft.id]);
    // A stream from this provider, which holds its folder until read, can go straight into another draft.
    const copy = await provider.createDraft({ subject: 'GreenMail draft copy', body: { text: 'Copy.' } });
    const source = await provider.getAttachmentStream(updated.id, added.id);
    const copied = await provider.addDraftAttachment(copy.draftId!, {
      filename: 'contract.pdf',
      mimeType: 'application/pdf',
      byteLength: file.length,
      content: source.content,
    });
    expect(copied.attachments?.map((item) => item.filename)).toEqual(['contract.pdf']);
    await provider.deleteDraft(copy.draftId!);
    await provider.deleteDraft(draft.draftId!);
  });

  it('builds a synthetic thread from Message-ID, References, and In-Reply-To', async () => {
    const subject = 'GreenMail thread root';
    await provider.send({
      to: [{ email: address }],
      subject,
      body: { text: 'root body' },
    });
    const root = await waitForMessage(provider, 'inbox', subject);
    await provider.send({
      to: [{ email: address }],
      replyToMessageId: root.id,
      body: { text: 'reply body' },
    });
    await waitForMessage(provider, 'sent', `Re: ${subject}`);
    const thread = await provider.getThread(root.threadId);
    expect(thread.messages.map((message) => message.body?.text)).toEqual(
      expect.arrayContaining(['root body', 'reply body']),
    );
    expect(thread.messages.every((message) => message.threadId === root.threadId)).toBe(true);
  });

  it('follows a draft another mail app saves again, and leaves it out once deleted', async () => {
    const subject = 'GreenMail draft saved elsewhere';
    await provider.send({ to: [{ email: address }], subject, body: { text: 'root body' } });
    const root = await waitForMessage(provider, 'inbox', subject);
    const draft = await provider.createDraft({ replyToMessageId: root.id, body: { text: 'first save' } });
    // Reading the draft leaves Drafts open on the provider's connection, so it
    // must notice the changes this other session makes below.
    const messageId = (await provider.getMessage(draft.id, { includeHeaders: true })).headers?.['Message-ID'];
    if (!messageId) throw new Error('The draft has no Message-ID');
    const admin = await adminClient();
    try {
      await admin.mailboxOpen('Drafts');
      const draftUids = async () => (await admin.search({ header: { 'Message-ID': messageId } }, { uid: true })) || [];
      const [uid] = await draftUids();
      const saved = uid === undefined ? false : await admin.fetchOne(String(uid), { source: true }, { uid: true });
      if (!saved || !saved.source) throw new Error('The draft is missing from Drafts');
      // Save it again under a new UID with the same Message-ID, then delete the first copy.
      await admin.append('Drafts', Buffer.from(saved.source.toString().replace('first save', 'second save')), [
        '\\Draft',
      ]);
      await admin.messageDelete(String(uid), { uid: true });

      await expect(provider.getDraft(draft.draftId!)).resolves.toMatchObject({
        id: draft.id,
        body: { text: expect.stringContaining('second save') },
      });
      const thread = await provider.getThread(root.threadId);
      expect(thread.messages.filter((message) => message.folder.id === 'Drafts').map((message) => message.id)).toEqual([
        draft.id,
      ]);

      await admin.messageDelete(await draftUids(), { uid: true });

      const after = await provider.getThread(root.threadId);
      expect(after.messages.map((message) => message.id)).toContain(root.id);
      expect(after.messages.map((message) => message.id)).not.toContain(draft.id);
      await expect(provider.getDraft(draft.draftId!)).rejects.toMatchObject({ code: 'not_found' });
    } finally {
      await admin.logout();
    }
  });

  it('reports a configured folder that disappears after setup', async () => {
    const staleCredentials = credentials();
    staleCredentials.folderOverrides = { ...staleCredentials.folderOverrides, archive: 'Vanishing' };
    const stale = makeProvider(new MemoryStore(), staleCredentials);
    try {
      expect(await stale.listFolders()).toContainEqual(expect.objectContaining({ id: 'Vanishing', role: 'archive' }));
      await stale.close();
      const client = await adminClient();
      try {
        await client.mailboxDelete('Vanishing');
      } finally {
        await client.logout();
      }
      await expect(stale.getFolderWarnings()).resolves.toContainEqual(
        expect.objectContaining({ role: 'archive', reason: 'stale_override' }),
      );
    } finally {
      await stale.close();
    }
  });
});
