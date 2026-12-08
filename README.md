<p align="center">
  <img src="docs/assets/fluxmail-banner.png" alt="Fluxmail" width="100%">
</p>

<p align="center"><a href="https://github.com/fluxmailai/fluxmail/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/fluxmailai/fluxmail/ci.yml?branch=main&amp;style=flat-square&amp;label=CI&amp;logo=github"></a> <a href="https://www.npmjs.com/package/fluxmail"><img alt="npm version" src="https://img.shields.io/npm/v/fluxmail?style=flat-square&amp;logo=npm&amp;color=1f4fcc"></a> <a href="https://github.com/fluxmailai/fluxmail/pkgs/container/fluxmail"><img alt="Container image" src="https://img.shields.io/badge/GHCR-container-2496ED?style=flat-square&amp;logo=docker&amp;logoColor=white"></a></p>

Fluxmail connects AI agents and apps to Gmail, Google Workspace, Microsoft 365, Outlook.com, and IMAP/SMTP mailboxes. Agents use MCP to list, search, read, draft, send, and organize email. Apps can call the REST API, and the `fluxmail` CLI works from a terminal.

You can use Fluxmail two ways:

- **[Fluxmail Cloud](#fluxmail-cloud)** is a hosted MCP server and REST API at `cloud.fluxmail.ai`. Connect your mailboxes in the Cloud dashboard and add one URL to your agent.
- **[Self-hosted Fluxmail](#self-hosted-fluxmail)** runs on your computer or in Docker. Your database and encrypted provider credentials stay on your infrastructure.

## Features

- 📬 Connect Gmail, Google Workspace, Microsoft 365, Outlook.com, and IMAP/SMTP mailboxes.
- 🤖 Give agents MCP tools to list, search, read, draft, reply, forward, send, schedule, and organize email.
- 🔌 Use the same mailbox operations from the REST API and CLI.
- 🧵 Fetch complete messages and threads, work across several mailboxes, and download attachments.
- ✉️ Attach files, preview a message before sending it, and send from an existing Gmail, Outlook, or IMAP alias.
- 🗂️ Mark mail as read, star or archive it, move it between folders, and send it to Trash or restore it.
- 📁 Create, rename, move, and delete folders, and manage Gmail labels and Outlook categories.
- 🔐 Limit each client to selected mailboxes and actions.
- 👥 Add team members and choose which mailboxes each can access on Business plans.

## Fluxmail Cloud

Fluxmail runs the server, and your mail stays with your email provider.

| Item           | Details                                                                      |
| -------------- | ---------------------------------------------------------------------------- |
| MCP server URL | `https://cloud.fluxmail.ai/mcp`                                              |
| Transport      | Streamable HTTP                                                              |
| Sign-in        | OAuth in your browser, or an agent key for scripts and clients without OAuth |

1. [Create a Cloud account](https://cloud.fluxmail.ai/sign-up) and connect a mailbox in [Mailboxes](https://cloud.fluxmail.ai/mailboxes).
2. Add the MCP server URL to your client. For VS Code and GitHub Copilot, add this to `.vscode/mcp.json`:

   ```json
   {
     "servers": {
       "fluxmail-cloud": {
         "type": "http",
         "url": "https://cloud.fluxmail.ai/mcp"
       }
     }
   }
   ```

3. Connect from your client. It opens Fluxmail in your browser, where you sign in, pick a workspace and the mailboxes the agent can use, and approve its permissions.

You can uncheck any permission when you approve. To request read-only access, use `https://cloud.fluxmail.ai/mcp?scopes=mail.read`. See [agent connections and permissions](https://fluxmail.ai/docs/cloud/permissions) for the default permissions and every scope.

To use Cloud from the CLI, install it with `npm install -g fluxmail` (Node.js 22.22 or later) and run `fluxmail login --cloud`. Scheduled sending isn't available from the CLI on Cloud. See [authentication and instances](https://fluxmail.ai/docs/authentication-and-instances).

[Connect an agent over MCP](https://fluxmail.ai/docs/cloud/mcp) has steps for ChatGPT, Claude, Claude Code, Codex, Cursor, and other clients. Cloud documentation:

- [Overview](https://fluxmail.ai/docs/cloud)
- [Quickstart](https://fluxmail.ai/docs/cloud/quickstart)
- [Connect mailboxes](https://fluxmail.ai/docs/cloud/mailboxes)
- [Agent connections and permissions](https://fluxmail.ai/docs/cloud/permissions)
- [REST API](https://fluxmail.ai/docs/cloud/rest-api)
- [Troubleshooting](https://fluxmail.ai/docs/cloud/troubleshooting)

## Self-hosted Fluxmail

You run the server yourself. Use the CLI to connect mailboxes, manage access, and run the service. Business and Enterprise plans add members.

Fluxmail requires Node.js 22.22 or later.

```bash
npm install -g fluxmail
fluxmail setup --name "Your name" --email you@example.com
```

Then follow the [quickstart](https://fluxmail.ai/docs/quickstart) to connect a mailbox and choose how you want to use Fluxmail: MCP, REST API, or CLI.

We recommend Full access for normal MCP use. It allows reading, sending, scheduling, drafts, organization, and moving mail into or out of Trash. Choose `read-write` or `read-only` for [restricted access](https://fluxmail.ai/docs/permissions).

See [Connect an MCP client](https://fluxmail.ai/docs/connect-an-mcp-client) for each client's configuration and for HTTP connections.

Self-hosted documentation:

- [Overview](https://fluxmail.ai/docs/overview)
- [Deploy with Docker](https://fluxmail.ai/docs/deploy-with-docker)
- [MCP tools](https://fluxmail.ai/docs/tools)
- [Build with REST](https://fluxmail.ai/docs/build-with-rest)
- [REST API](https://fluxmail.ai/docs/rest-api)
- [Permissions](https://fluxmail.ai/docs/permissions)
- [Configuration](https://fluxmail.ai/docs/configuration)
- [CLI reference](https://fluxmail.ai/docs/cli)
- [Gmail setup](https://fluxmail.ai/docs/connect-gmail-to-mcp)
- [Outlook setup](https://fluxmail.ai/docs/connect-outlook-to-mcp)
- [IMAP setup](https://fluxmail.ai/docs/connect-an-imap-mailbox)
- [Architecture](https://fluxmail.ai/docs/architecture)
- [Teams and plans](https://fluxmail.ai/docs/teams-and-plans)
- [Authentication and instances](https://fluxmail.ai/docs/authentication-and-instances)
- [Troubleshooting](https://fluxmail.ai/docs/troubleshooting)

## Plans and license

Cloud plans are listed on [Fluxmail pricing](https://fluxmail.ai/pricing). For self-hosted Fluxmail, the Personal plan supports three mailboxes and one member. Paid plans raise those limits for teams that share an instance.

Self-hosted Fluxmail is source available under the [Elastic License 2.0](LICENSE.md). You may use, modify, create derivative works, and redistribute Fluxmail subject to that license.

Official Pro, Business, and Enterprise entitlements require a valid Fluxmail license key. ELv2 does not allow you to change or circumvent license key functionality, remove protected functionality, or provide Fluxmail itself as a hosted or managed service that exposes a substantial set of its features. Use of the Fluxmail name and logos is also subject to the [Fluxmail Terms of Service](https://fluxmail.ai/terms).
