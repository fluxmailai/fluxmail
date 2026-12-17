---
title: 'Telemetry'
description: 'Turn off anonymous telemetry and see what usage data and optional feedback Fluxmail sends.'
updated: '2026-12-17'
---

Fluxmail collects anonymous usage events and error reports by default. You can turn them off without disabling email operations or feedback you explicitly choose to send.

## Turn telemetry off

```bash
fluxmail telemetry disable
```

You can also set `FLUXMAIL_TELEMETRY=0` or `DO_NOT_TRACK=1`. Any disabling source takes priority over an enabling source. Use `fluxmail telemetry status` to check the effective state. These settings disable both usage events and error reports.

## Collected data

Events include a random installation ID, the Fluxmail and Node.js versions, operating system and architecture. They identify the installation as self-hosted. Operation events record the CLI command, MCP tool or REST operation, its outcome, duration and selected feature modes. CLI events also note when a command used a Fluxmail Cloud profile.

Depending on the operation, events can also include:

- Mailbox type and provider failures: whether the mailbox is Gmail, Outlook or IMAP. For a failure, the step that failed, a fixed category such as a timeout or a refused connection, and the HTTP status, network error code or IMAP response code. The provider's message is not sent.
- Timings and result pages: how long each step of an IMAP operation took, and whether an email list or search reached the end of its results or stopped at a limit.
- Rejected requests: a fixed reason when Fluxmail rejects a search query or refuses a request, such as an invalid date or an expired page token. When an MCP tool call doesn't match the tool's input schema, the name of the first rejected argument, a reason such as `missing` and how many problems the call had. A name that isn't in the schema is recorded as `unrecognized_key`. Query text, argument values and error messages are not sent.
- Feature choices: the option an operation used, such as the message action, whether an email listing used a typed search query, whether a send was scheduled, which kinds of body an email had, how an attachment was returned, and whether an email was sent from the send card that some MCP apps show.
- Startup: the phase that failed and a fixed reason or filesystem error code, the connection's permission profile (`read-only`, `read-write`, `full` or `custom`, without the permissions in a custom policy), and whether the data directory, instance and profile were set explicitly or left at their defaults.
- Mailbox setup: how sign-in was completed, such as through the public URL or a local callback and with a built-in or custom provider application, how long setup requests took and their HTTP status, and a fixed category when setup fails or Google or Microsoft refuses access.
- Installation size: the plan, and mailbox and member counts, including mailbox totals by provider.
- MCP clients: the client's self-reported name and version, limited to 128 and 64 characters and kept as the client supplies them, a client category such as `claude_code`, and the MCP protocol version. MCP sign-in, approval, token and revocation events record their outcomes and OAuth error codes, and whether a token request exchanged a code or refreshed a token.

Internal, provider, timeout and uncertain-send failures also produce error reports with the operation name and a safe error code.

Fluxmail sends at most 10 events an hour for the same failed operation and error code, counted separately for the CLI, MCP and REST. Later failures in that hour send no usage event or error report. Fluxmail counts them in `telemetry.repeats.json` in the data directory, which holds only the interface, operation name, error code, the time the hour started and the counts. When the same failure happens again after the hour, its event carries that count. Fluxmail never sends a count more than 30 days old. It deletes an older count the next time it runs a command or handles an MCP or REST request, and about once an hour while a server keeps running. Turning telemetry off deletes the file. `fluxmail telemetry disable` deletes it right away. With `FLUXMAIL_TELEMETRY=0` or `DO_NOT_TRACK=1` set, Fluxmail deletes it the next time it runs a command or handles a request.

## Data excluded from anonymous telemetry

Except for the MCP client's self-reported name and version, the stdio permission profile and the rejected argument names described above, anonymous telemetry excludes command arguments, email and mailbox data, identifiers, search text, file paths, credentials, configuration values and request payloads. It never sends provider responses, original error messages or stack traces. Person profiles and GeoIP lookup are disabled.

Excluded details include server names and addresses, folder names and labels, attachment names and content, recipients, message and delivery IDs, account IDs, page tokens, instance names, session tokens and file contents. Setup events exclude pasted callback URLs, exact timeout settings and the request ID returned in CLI errors and local server logs. MCP OAuth activity excludes client names and URLs, redirect addresses, codes, tokens, permissions, mailboxes and email addresses; the client name and version on MCP connection, tool and send card events are the separate exception above. Startup plan reporting excludes license keys and addresses.

## Feedback you choose to send

When you explicitly ask an MCP client to submit feedback, `send_feedback` sends the message, category, product type, package version and any approved diagnostics and reply address to the Fluxmail Cloud feedback intake. This works even when anonymous telemetry is disabled. Review and confirm the message, diagnostics and exact optional reply address before submitting. A client must never choose or attach a connected mailbox address automatically. You can choose another address or send feedback without one. Exclude mail contents, attachments, raw tool arguments, logs, credentials, full connected-account lists and conversation history. When telemetry is enabled, the operation event records success or failure without the message, category, diagnostics, reply address or feedback ID.

Cloud stores reports and the chosen reply address privately for 90 days. They also go to feedback service providers and may be included in team notifications. Those copies have separate retention policies. The [privacy policy](https://fluxmail.ai/privacy#4-when-and-with-whom-do-we-share-your-personal-information) lists the service providers. The reply address is labeled user-provided and unverified. It is not verified, automatically emailed, or used for authentication or as an analytics identity. See [sending feedback](/docs/tools#send-feedback) for supported diagnostics, submission limits, data-transfer details and the administrator setting that disables submissions.
