import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composedFolder, decomposedFolder, greenMailAccount, host, MemoryStore, waitForMessage } from './greenmail.js';

const { address, makeProvider, adminClient, prepare } = greenMailAccount('folders', 'pwd4');

describe.skipIf(!host)('GreenMail folders and flags', () => {
  const store = new MemoryStore();
  const provider = makeProvider(store);

  beforeAll(() => prepare(provider), 15_000);

  afterAll(async () => {
    await provider.close();
  });

  it('continues pagination deterministically across folders', async () => {
    const subject = 'GreenMail cross-folder pagination';
    for (const body of ['first', 'second']) {
      await provider.send({ to: [{ email: address }], subject, body: { text: body } });
    }
    const inbox = await provider.listMessages({ folder: 'inbox', subject });
    await provider.modify([inbox.items[0]!.id], 'archive');

    const found = [];
    let pageToken: string | undefined;
    do {
      const page = await provider.listMessages({ subject }, { pageSize: 1, ...(pageToken ? { pageToken } : {}) });
      found.push(...page.items);
      pageToken = page.nextPageToken;
    } while (pageToken);

    expect(found).toHaveLength(4);
    expect(new Set(found.map((message) => `${message.folder.id}:${message.id}`)).size).toBe(4);
    expect(new Set(found.map((message) => message.folder.role))).toEqual(new Set(['inbox', 'sent', 'archive']));
  }, 15_000);

  it('marks a message answered after a reply and forwarded after a forward', async () => {
    const subject = 'GreenMail replied flags';
    await provider.send({ to: [{ email: address }], subject, body: { text: 'reply to me' } });
    const message = await waitForMessage(provider, 'inbox', subject);
    const location = (await store.findById(message.id))!;
    const flags = async () => {
      const client = await adminClient();
      try {
        const lock = await client.getMailboxLock(location.mailboxPath);
        try {
          const fetched = await client.fetchOne(String(location.uid), { flags: true }, { uid: true });
          return fetched ? [...(fetched.flags ?? [])] : [];
        } finally {
          lock.release();
        }
      } finally {
        await client.logout();
      }
    };

    await provider.markReplied(message.id, 'reply');
    expect(await flags()).toContain('\\Answered');
    await provider.markReplied(message.id, 'forward');
    expect(await flags()).toEqual(expect.arrayContaining(['\\Answered', '$Forwarded']));
    await expect(provider.markReplied('im_missing', 'reply')).resolves.toBeUndefined();

    const draft = await provider.createDraft({ replyToMessageId: message.id, body: { text: 'Draft reply' } });
    await expect(provider.findRepliedMessage(draft.draftId!)).resolves.toBe(message.id);
    const unrelated = await provider.createDraft({ to: [{ email: address }], body: { text: 'New' } });
    await expect(provider.findRepliedMessage(unrelated.draftId!)).resolves.toBeUndefined();
  }, 15_000);

  it('changes flags, moves through special folders, and only deletes explicitly', async () => {
    const subject = 'GreenMail modify lifecycle';
    await provider.send({
      to: [{ email: address }],
      subject,
      body: { text: 'move me' },
    });
    const message = await waitForMessage(provider, 'inbox', subject);

    await provider.modify([message.id], 'markRead');
    expect((await provider.getMessage(message.id)).flags.read).toBe(true);
    await provider.modify([message.id], 'markUnread');
    expect((await provider.getMessage(message.id)).flags.read).toBe(false);
    await provider.modify([message.id], 'star');
    expect((await provider.getMessage(message.id)).flags.starred).toBe(true);
    await expect(
      provider.listMessages({ folder: 'inbox', subject, read: false, starred: true }),
    ).resolves.toMatchObject({ items: [expect.objectContaining({ id: message.id })] });
    await provider.modify([message.id], 'unstar');
    expect((await provider.getMessage(message.id)).flags.starred).toBe(false);

    await provider.modify([message.id], 'archive');
    expect(await provider.getMessage(message.id)).toMatchObject({ id: message.id, folder: { role: 'archive' } });
    await provider.modify([message.id], 'trash');
    expect(await provider.getMessage(message.id)).toMatchObject({ id: message.id, folder: { role: 'trash' } });
    await provider.modify([message.id], 'untrash');
    expect(await provider.getMessage(message.id)).toMatchObject({ id: message.id, folder: { role: 'inbox' } });
    await provider.modify([message.id], { move: 'Spam' });
    expect(await provider.getMessage(message.id)).toMatchObject({ id: message.id, folder: { role: 'spam' } });
    await provider.modify([message.id], 'delete');
    await expect(provider.getMessage(message.id)).rejects.toMatchObject({ code: 'not_found' });
  }, 15_000);

  it('creates folders and subfolders with the server separator, and moves mail into them', async () => {
    const client = await adminClient();
    let separator: string;
    try {
      separator = (await client.list()).find((folder) => folder.path === 'INBOX')!.delimiter;
    } finally {
      await client.logout();
    }
    // GreenMail keeps its folders between runs, so each run uses new names.
    const parent = `Created ${Date.now()}`;
    const child = `${parent}${separator}2026${separator}Q1`;

    await expect(provider.createFolder(parent)).resolves.toEqual({ id: parent, name: parent });
    await expect(provider.createFolder(child)).resolves.toEqual({ id: child, name: child });
    // The missing level between them was created too.
    const listed = (await provider.listFolders()).map((folder) => folder.name);
    expect(listed).toEqual(expect.arrayContaining([parent, `${parent}${separator}2026`, child]));

    // Asking again returns the same folders without an error.
    await expect(provider.createFolder(` ${parent} `)).resolves.toEqual({ id: parent, name: parent });
    await expect(provider.createFolder(child)).resolves.toEqual({ id: child, name: child });
    expect((await provider.listFolders()).filter((folder) => folder.name === child)).toHaveLength(1);

    await expect(provider.createFolder('Trash')).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(provider.createFolder(`${parent}${separator}`)).rejects.toMatchObject({ code: 'invalid_request' });

    const subject = `GreenMail created folder ${parent}`;
    await provider.send({ to: [{ email: address }], subject, body: { text: 'sort me' } });
    const message = await waitForMessage(provider, 'inbox', subject);
    // A new provider has no folder listing cached, as after a restart between the two calls.
    const fresh = makeProvider(store);
    try {
      const folder = await fresh.createFolder(`${parent}${separator}Receipts`);
      await fresh.modify([message.id], { move: folder.name });
      expect(await fresh.getMessage(message.id)).toMatchObject({ id: message.id, folder: { id: folder.id } });
      await expect(fresh.listMessages({ folder: folder.name, subject })).resolves.toMatchObject({
        items: [expect.objectContaining({ id: message.id })],
      });
    } finally {
      await fresh.close();
    }
    await provider.modify([message.id], { move: child });
    expect(await provider.getMessage(message.id)).toMatchObject({ folder: { id: child } });
  }, 15_000);

  it('deletes only empty folders without subfolders', async () => {
    const client = await adminClient();
    let separator: string;
    try {
      separator = (await client.list()).find((folder) => folder.path === 'INBOX')!.delimiter;
    } finally {
      await client.logout();
    }
    const empty = `Delete me ${Date.now()}`;
    const parent = `Delete parent ${Date.now()}`;
    const child = `${parent}${separator}Child`;

    await provider.createFolder(empty);
    await expect(provider.deleteFolder(empty)).resolves.toEqual({ id: empty, name: empty });
    expect((await provider.listFolders()).map((folder) => folder.id)).not.toContain(empty);
    await expect(provider.deleteFolder(empty)).rejects.toMatchObject({ code: 'not_found' });

    await provider.createFolder(child);
    const subject = `GreenMail delete folder ${parent}`;
    await provider.send({ to: [{ email: address }], subject, body: { text: 'keep me' } });
    const message = await waitForMessage(provider, 'inbox', subject);
    await provider.modify([message.id], { move: child });

    await expect(provider.deleteFolder(child)).rejects.toMatchObject({
      code: 'invalid_request',
      message: `"${child}" still has 1 message. Move or trash it first.`,
    });
    await expect(provider.deleteFolder(parent)).rejects.toMatchObject({
      code: 'invalid_request',
      message: `"${parent}" has subfolders. Delete them first.`,
    });
    // Nothing was deleted, so the message is still in the subfolder.
    expect(await provider.getMessage(message.id)).toMatchObject({ folder: { id: child } });
    await expect(provider.deleteFolder('INBOX')).rejects.toMatchObject({ code: 'invalid_request' });

    await provider.modify([message.id], { move: 'inbox' });
    await expect(provider.deleteFolder(child)).resolves.toEqual({ id: child, name: child });
    await expect(provider.deleteFolder(parent)).resolves.toEqual({ id: parent, name: parent });
    const listed = (await provider.listFolders()).map((folder) => folder.id);
    expect(listed).not.toContain(child);
    expect(listed).not.toContain(parent);
    expect(await provider.getMessage(message.id)).toMatchObject({ folder: { role: 'inbox' } });
  }, 20_000);

  it('finds accented folders in either Unicode form', async () => {
    const subject = 'GreenMail accented folders';
    await provider.send({ to: [{ email: address }], subject, body: { text: 'file me' } });
    const message = await waitForMessage(provider, 'inbox', subject);

    await provider.modify([message.id], { move: 'Comptabilité' });
    expect(await provider.getMessage(message.id)).toMatchObject({ folder: { id: decomposedFolder } });
    await expect(provider.listMessages({ folder: 'Comptabilité', subject })).resolves.toMatchObject({
      items: [expect.objectContaining({ id: message.id })],
    });

    await provider.modify([message.id], { move: composedFolder.normalize('NFD') });
    expect(await provider.getMessage(message.id)).toMatchObject({ folder: { id: composedFolder } });
    await expect(provider.listMessages({ folder: composedFolder.normalize('NFD'), subject })).resolves.toMatchObject({
      items: [expect.objectContaining({ id: message.id })],
    });

    await expect(provider.modify([message.id], { move: 'Reunions' })).rejects.toMatchObject({ code: 'not_found' });
  }, 15_000);

  it('continues pages of an accented folder typed in the other Unicode form', async () => {
    const subject = 'GreenMail accented pages';
    for (const text of ['one', 'two']) {
      await provider.send({ to: [{ email: address }], subject, body: { text } });
    }
    for (let attempt = 0; attempt < 30; attempt++) {
      if ((await provider.listMessages({ folder: 'inbox', subject })).items.length === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const sent = (await provider.listMessages({ folder: 'inbox', subject })).items.map((message) => message.id);
    expect(sent).toHaveLength(2);
    await provider.modify(sent, { move: decomposedFolder });

    const first = await provider.listMessages({ folder: 'Comptabilité', subject }, { pageSize: 1 });
    expect(first.nextPageToken).toBeTruthy();
    const second = await provider.listMessages(
      { folder: decomposedFolder, subject },
      { pageSize: 1, pageToken: first.nextPageToken },
    );
    expect([...first.items, ...second.items].map((message) => message.id).sort()).toEqual([...sent].sort());
  }, 15_000);

  it('reconnects after close and keeps stable IDs through the state store', async () => {
    const subject = 'GreenMail reconnect';
    await provider.send({ to: [{ email: address }], subject, body: { text: 'persist me' } });
    const before = await waitForMessage(provider, 'inbox', subject);
    await provider.close();
    const restarted = makeProvider(store);
    try {
      const after = await waitForMessage(restarted, 'inbox', subject);
      expect(after.id).toBe(before.id);
      await expect(restarted.getMessage(before.id)).resolves.toMatchObject({ body: { text: 'persist me' } });
    } finally {
      await restarted.close();
    }
  });
});
