# Fluxmail

Fluxmail gives Antigravity access to your email. It works with Gmail, Google Workspace, Outlook, Microsoft 365, iCloud Mail, Yahoo Mail, AOL, Fastmail, and other providers that support IMAP and SMTP.

## Before you start

You need a [Fluxmail Cloud](https://fluxmail.ai/cloud) account with an active plan or trial, and at least one connected mailbox. The [quickstart](https://fluxmail.ai/docs/cloud/quickstart) covers both.

## Connect

The first time Antigravity uses Fluxmail, it asks you to sign in through your browser. Choose the mailboxes Antigravity can use, then approve its permissions. To sign in sooner, open Fluxmail under **Plugins** > **Installed**.

The plugin asks to read, draft, organize, trash, and send email. You can uncheck any of these before you approve. It doesn't ask for permission to permanently delete email.

To change mailboxes or disconnect Antigravity later, open [Connections](https://cloud.fluxmail.ai/connections).

## What you can do

- Search several mailboxes at once and read messages, threads, and attachments, including text in PDFs.
- Write and edit drafts, then send, schedule, reply, or forward from any mailbox you approved.
- Label, star, archive, and move email, or move it to Trash and restore it.
- Check scheduled emails and cancel them before they go out.

See [permissions](https://fluxmail.ai/docs/cloud/permissions) for the tools each permission allows.

Try asking:

- "Which emails across my work and personal inboxes still need a reply?"
- "What's the total and due date on the latest invoice PDF in my email?"

## How it works

The plugin contains one remote MCP server, `https://cloud.fluxmail.ai/mcp`. It installs no local programs, hooks, or rules.

## Help and license

See [troubleshooting](https://fluxmail.ai/docs/cloud/troubleshooting) or email hello@fluxmail.ai. Read the [privacy policy](https://fluxmail.ai/privacy) and [terms](https://fluxmail.ai/terms).

The plugin files are source available under the [Elastic License 2.0](LICENSE.md).
