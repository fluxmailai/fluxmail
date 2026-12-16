import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ModifyAction } from '@fluxmail/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cliMailFixture, runCli } from './cliMailFixtures.js';

describe('CLI mail process integration', { timeout: 15_000 }, () => {
  const { dataDir, provider, listen, close } = cliMailFixture();

  beforeAll(listen);

  afterAll(close);

  it('runs a subprocess through HTTP, authentication, EmailService, and the provider', async () => {
    const labels = await runCli(dataDir, ['labels', 'list']);
    expect(labels.status, labels.stderr).toBe(0);
    expect(JSON.parse(labels.stdout)).toEqual({ data: [{ id: 'Label_e2e', name: 'E2E label' }] });
    expect(provider.listLabels).toHaveBeenCalledOnce();

    const modified = await runCli(dataDir, ['emails', 'modify', 'add-labels', 'msg_e2e', '--label', 'E2E label']);
    expect(modified.status, modified.stderr).toBe(0);
    expect(provider.modify).toHaveBeenCalledWith(['msg_e2e'], {
      addLabels: ['E2E label'],
    } satisfies ModifyAction);
  });

  it('uses redirected stdin as a plain-text body across the process boundary', async () => {
    const created = await runCli(
      dataDir,
      ['drafts', 'create', '--to', 'recipient@example.com', '--subject', 'stdin E2E'],
      'body supplied through stdin',
    );

    expect(created.status, created.stderr).toBe(0);
    expect(provider.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        to: [{ email: 'recipient@example.com' }],
        subject: 'stdin E2E',
        body: { text: 'body supplied through stdin' },
      }),
    );
    expect(JSON.parse(created.stdout)).toMatchObject({ data: { draftId: 'draft_e2e' } });
  });

  it('passes REST JSON stdin and binary attachments across the process and HTTP boundaries', async () => {
    const modified = await runCli(
      dataDir,
      ['emails', 'modify', '--input', '-'],
      JSON.stringify({ messageIds: ['msg_json_e2e'], action: 'move', folder: 'Projects' }),
    );
    expect(modified.status, modified.stderr).toBe(0);
    expect(provider.modify).toHaveBeenCalledWith(['msg_json_e2e'], { move: 'Projects' });

    const outputPath = path.join(dataDir, 'downloaded-e2e.txt');
    const downloaded = await runCli(dataDir, ['attachments', 'download', 'msg_e2e', 'att_e2e', '--output', outputPath]);
    expect(downloaded.status, downloaded.stderr).toBe(0);
    expect(readFileSync(outputPath, 'utf8')).toBe('e2e');
    expect(provider.getAttachment).toHaveBeenCalledWith('msg_e2e', 'att_e2e', { maxBytes: 1024 });
    expect(JSON.parse(downloaded.stdout)).toMatchObject({
      data: { output: outputPath, mimeType: 'text/plain', sizeBytes: 3 },
    });
  });
});
