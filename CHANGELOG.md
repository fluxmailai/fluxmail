# Changelog

Fluxmail records user-facing changes in this file. The format follows [Common Changelog](https://common-changelog.org/).

## [Unreleased]

## [0.38.0] - 2027-01-01

### Added

- [CLI] Fill in the servers for Sky Mail (`sky.com`) addresses when adding an IMAP mailbox ([#477](https://github.com/fluxmailai/fluxmail/pull/477))
- [CLI / REST] Say how to fix a rejected Sky Mail login when connecting a mailbox: use the Sky iD password, because Sky no longer offers app passwords, and sync it with email apps through Unlock your emails on Sky's help page ([#477](https://github.com/fluxmailai/fluxmail/pull/477))

### Fixed

- [MCP / CLI / REST] Return the messages found so far when one search for the rest of an IMAP thread runs far past its time limit, with `incomplete: true`. Fluxmail stopped only between searches before, so a mail server that kept working on one could hold up reading the thread for more than a minute ([#475](https://github.com/fluxmailai/fluxmail/pull/475))
- [MCP / CLI / REST] Finish more searches that combine dates with a sender, subject, text or other filter on IMAP servers that end a search that matches nothing without listing a result, as iCloud's appears to. Fluxmail took that for a refusal and went back to reading the date of every message, so a page could run out of time with nothing on it ([#476](https://github.com/fluxmailai/fluxmail/pull/476))

## [0.37.4] - 2026-12-31

### Fixed

- [MCP / CLI / REST] Get to the end of a search that combines dates with other filters in an IMAP folder that has lost most of its mail, when the server is slow to search the rest. Since 0.37.3, every page of such a search could come back empty and offer another one ([#470](https://github.com/fluxmailai/fluxmail/pull/470))
- [MCP / CLI / REST] Finish more repeat searches with an `after` date in IMAP mailboxes with many folders on a slow or distant mail server. Fluxmail read the arrival dates of the mail in every folder for each search. While it runs, a Fluxmail server now remembers the newest date in each folder for up to a day, and skips folders that have only older mail and got no new mail since. Commands on a local instance start fresh each time, so they don't get faster ([#471](https://github.com/fluxmailai/fluxmail/pull/471))
- [MCP / CLI / REST] List or search an IMAP folder when the server refuses to send one of its messages. The page leaves that message out, with `exhausted: false` and a `message_unavailable` warning. It failed with `provider_unavailable` on every try before, so older mail in the folder couldn't be reached. A page still fails when the server refuses a request and leaves more than 10 of its messages unsent, or when it refuses every message Fluxmail asks for in the folder ([#473](https://github.com/fluxmailai/fluxmail/pull/473))
- [MCP / CLI / REST] Stop listing a blank email when another mail app changes a message's flags while Fluxmail reads an IMAP folder ([#473](https://github.com/fluxmailai/fluxmail/pull/473))

## [0.37.3] - 2026-12-27

### Fixed

- [MCP / CLI / REST] Stop retrying a scheduled message that keeps failing 24 hours after its scheduled time, and mark it `failed`. It was retried with no limit, so an old message could go out weeks later. Its `lastError` says that it wasn't sent and why ([#467](https://github.com/fluxmailai/fluxmail/pull/467))
- [MCP / CLI / REST] Finish more searches that combine dates with a sender, subject, text or other filter on IMAP servers that send arrival dates slowly, such as iCloud's. Fluxmail read the date of every message in a folder, which can take minutes, and the page often ran out of time with nothing on it. The server now searches the dates of what's left of the folder, except on Yahoo Mail and AOL Mail, where that takes longer ([#468](https://github.com/fluxmailai/fluxmail/pull/468))
- [MCP / CLI / REST] Search an IMAP folder in fewer steps when most of its mail has been deleted or moved and the search combines dates with other filters ([#468](https://github.com/fluxmailai/fluxmail/pull/468))
- [MCP / CLI / REST] Add a `search_incomplete` warning to an empty IMAP list or search page that has more mail to check, so an agent doesn't take it for a search that found nothing ([#468](https://github.com/fluxmailai/fluxmail/pull/468))

## [0.37.2] - 2026-12-26

### Fixed

- [MCP / CLI / REST] End a send or forward as `failed` when it stops before the message goes out, such as when its draft or the original message can't be read, or when an IMAP account's SMTP server can't be reached. It ended as `uncertain` before and asked you to check Sent. A send that may have gone out is still `uncertain` ([#464](https://github.com/fluxmailai/fluxmail/pull/464))
- [MCP / CLI / REST] Keep a scheduled message queued and try it again when an IMAP account's SMTP connection fails before the message goes out, or when Gmail or Outlook can't be found or refuses the connection. The message was marked `uncertain` and never sent ([#464](https://github.com/fluxmailai/fluxmail/pull/464))
- [MCP / CLI / REST] Say that the message was not sent when a send fails because the account must be connected again, the provider is rate limiting requests or the provider can't complete the request ([#464](https://github.com/fluxmailai/fluxmail/pull/464))
- [MCP / CLI / REST] End a request to schedule a message as `failed` when its draft can't be saved or read. It ended as `uncertain`, though nothing was scheduled ([#464](https://github.com/fluxmailai/fluxmail/pull/464))

## [0.37.1] - 2026-12-23

### Fixed

- [MCP / CLI / REST] Fail with `provider_unavailable` when an IMAP server refuses to search or list a folder. Fluxmail returned an empty page with `exhausted: true`, as if nothing matched. A search over several folders keeps the matches from the others, with `exhausted: false` and a `folder_unavailable` warning that names the refused folder, and fails if the others have no matches ([#462](https://github.com/fluxmailai/fluxmail/pull/462))
- [MCP / CLI / REST] Keep a message's ID when an IMAP server refuses the search for where the message moved, and fail with `provider_unavailable`. Fluxmail returned `not_found` and forgot the ID. A thread returns the messages it can read with `incomplete: true` ([#462](https://github.com/fluxmailai/fluxmail/pull/462))
- [MCP / CLI / REST] Change the other messages in a batch when an IMAP server refuses the search for one that moved. Every message in the batch is then listed in `uncertainIds`, including the ones that changed. Deleting messages still reports each one separately ([#462](https://github.com/fluxmailai/fluxmail/pull/462))
- [MCP / CLI / REST] End a send or forward as `uncertain` when an IMAP server refuses the search for its draft or the original message, though nothing was sent. It failed with `not_found` before. A scheduled send stays queued and tries again ([#462](https://github.com/fluxmailai/fluxmail/pull/462))
- [MCP / CLI / REST] Keep a text search going on an IMAP server that reads every message to search it, when searching 250 messages takes longer than a page allows. The search stopped with a `search_timeout` error that asked for a narrower search, and asking for the same page again failed the same way ([#458](https://github.com/fluxmailai/fluxmail/pull/458))
- [MCP / CLI / REST] Return the messages a list or search page has already read when a slow IMAP server hasn't sent all of their previews in time, or drops the connection while sending them. Each missing preview has a `snippet_unavailable` warning. With `includeSearchContext`, a message whose text runs late moves to the next page, or comes back without its context when it's the first on its page. The whole page failed before, usually with `search_timeout` ([#459](https://github.com/fluxmailai/fluxmail/pull/459))
- [MCP / CLI / REST] Report an error when the IMAP connection closes between two steps of a search. The search could say it had finished and leave out older matches ([#459](https://github.com/fluxmailai/fluxmail/pull/459))
- [MCP / CLI / REST] Search a large IMAP folder in fewer steps when a text search has several words, or combines words or other filters with dates. On a mail server that takes a few hundred milliseconds to answer each command, these searches went through the folder 500 messages at a time and often stopped at the time limit with only part of the results ([#461](https://github.com/fluxmailai/fluxmail/pull/461))
- [CLI] Wait for a send or forward on a local instance to finish and print its result, unless `--timeout` is set. The command reported `request_timeout` once the request deadline passed, then kept running until the message went out or failed ([#453](https://github.com/fluxmailai/fluxmail/pull/453))
- [MCP / CLI / REST] Never send a held-back count of repeated failures in anonymous telemetry once it's more than 30 days old, and delete old counts from `telemetry.repeats.json`. Turning telemetry off now deletes the file ([#452](https://github.com/fluxmailai/fluxmail/pull/452))
- [MCP] Send one anonymous telemetry event a day from a running server for each MCP client's name, version, transport and protocol version. Clients that reconnect for every request sent an event each time. A successful `server/discover` request no longer sends a second event ([#457](https://github.com/fluxmailai/fluxmail/pull/457))

## [0.37.0] - 2026-12-17

### Changed

- [MCP / REST] Record in anonymous telemetry the mailbox type on successful operations, whether an email list or search reached the end of its results, and a fixed reason for six kinds of refused request, such as an expired page token ([#427](https://github.com/fluxmailai/fluxmail/pull/427))
- [MCP / CLI / REST] Send at most 10 anonymous telemetry events an hour for the same failed operation and error code. Fluxmail counts the rest in `telemetry.repeats.json` in the data directory and sends the count with the first event for that failure after the hour ends ([#427](https://github.com/fluxmailai/fluxmail/pull/427))
- Stop saving IMAP message subjects in Fluxmail's database, and clear the subjects earlier versions saved there ([#426](https://github.com/fluxmailai/fluxmail/pull/426))

### Added

- [CLI] Print a message on standard error when a send or forward ends `uncertain`: a retry with the same idempotency key won't send again, so check the Sent folder or the recipient before using a new key. Standard output and the exit code don't change ([#427](https://github.com/fluxmailai/fluxmail/pull/427))

### Fixed

- [MCP / CLI / REST] Accept the next page of an email list or search when `includeSnippet` changes between pages. Fluxmail refused it as an invalid or expired page token, and the refusal now says what a page token is tied to ([#448](https://github.com/fluxmailai/fluxmail/pull/448))
- [MCP / CLI / REST] Say that an IMAP or SMTP server's certificate has expired and that whoever runs the server has to renew it, instead of saying that the mail provider couldn't complete the request ([#432](https://github.com/fluxmailai/fluxmail/pull/432))
- [MCP / CLI / REST] Report an IMAP or SMTP server that accepts a TLS connection but doesn't send its greeting in time as a connection timeout. Fluxmail said the security mode didn't match the port ([#442](https://github.com/fluxmailai/fluxmail/pull/442))

## [0.36.0] - 2026-12-14

### Changed

- [MCP] Explain a rejected tool argument in plain words in the `invalid_request` error, such as `messageId: is required`, `category: must be one of "bug", "feature" or "other"` or `messageIds: must have from 1 to 100 items`, in place of the validator's generic text ([#419](https://github.com/fluxmailai/fluxmail/pull/419))
- [MCP / CLI / REST] Keep an IMAP mailbox's connection open for 60 seconds after a listing or search, so the next listing or search skips connecting and signing in ([#422](https://github.com/fluxmailai/fluxmail/pull/422))

### Fixed

- [MCP / CLI / REST] Fail with `not_found` instead of `provider_unavailable` when reading or changing IMAP mail whose folder another mail app renamed or deleted. A thread leaves that folder out and reports `incomplete: true`, and a scheduled send whose draft folder is gone says so ([#423](https://github.com/fluxmailai/fluxmail/pull/423))
- [MCP / CLI / REST] Fail a scheduled send at once when the IMAP server's reply for its draft can't be read, instead of retrying it until it runs out of attempts. Its `lastError` says to send the draft from the mail provider's own app ([#418](https://github.com/fluxmailai/fluxmail/pull/418))
- [MCP / CLI / REST] Close a mailbox's open IMAP connections when another Fluxmail process changes its credentials. They stayed open next to the new ones and could use up the mail server's connection limit ([#422](https://github.com/fluxmailai/fluxmail/pull/422))
- [MCP] Say in `get_thread`'s `invalid_request` error that `pageSize` takes 1 to 25, and when it's too big, that `nextPageToken` reads the rest. The tool's `pageSize` now describes the same limit, since agents often passed the 100 that `list_emails` accepts ([#417](https://github.com/fluxmailai/fluxmail/pull/417))

## [0.35.2] - 2026-12-13

### Fixed

- [MCP / CLI / REST] Schedule a send or forward when the IMAP server stops answering while Fluxmail reads back the draft it just saved for it. The call failed with `provider_unavailable` and left the draft in Drafts with nothing scheduled to send it, so trying again saved a second copy ([#414](https://github.com/fluxmailai/fluxmail/pull/414))
- [MCP / CLI / REST] Read IMAP attachments and message bodies whole when the mail server answers part of a download with more or less than Fluxmail asked for, as Yahoo Mail sometimes does. Fluxmail kept the first 64 KiB of such a part without an error, so `create_draft` could save a truncated copy of an attachment and `download_attachment` could return one. Fluxmail now reads the part again in one request, and fails with `provider_unavailable` if the second read doesn't start with the same bytes ([#411](https://github.com/fluxmailai/fluxmail/pull/411))
- [MCP / CLI / REST] List and read IMAP messages whose server reply has a malformed flag or arrival date. Fluxmail left these messages out of listings and failed to read them. A message whose flags still can't be read is listed as unread and not starred ([#410](https://github.com/fluxmailai/fluxmail/pull/410))
- [MCP / CLI / REST] Return the IMAP thread messages read so far, marked `incomplete: true`, when the mail server doesn't answer the search for a thread's replies in time. The whole call failed with `provider_unavailable` ([#412](https://github.com/fluxmailai/fluxmail/pull/412))
- [MCP / CLI / REST] Say that trying again won't help when Fluxmail can't read an IMAP message because the mail server's reply for it is invalid. The `provider_unavailable` error now has its own message and `reason: "message_unreadable"`, and says when a draft was saved even though Fluxmail couldn't read it back. The CLI shows the new message without the reason ([#409](https://github.com/fluxmailai/fluxmail/pull/409))
- [CLI / REST] Add the reason, step and I/O error code of a failed IMAP mailbox server check to anonymous connection telemetry, and stop sending an error report when the host, port, security mode or certificate entered was wrong ([#413](https://github.com/fluxmailai/fluxmail/pull/413))

## [0.35.1] - 2026-12-11

### Fixed

- [MCP / CLI / REST] List, search and read IMAP messages that the mail server describes in a reply that breaks IMAP's syntax, as iCloud Mail does for some messages. Fluxmail left these messages out and still reported the folder as fully listed. It now reads their sender, recipients, subject and date from the message headers. When a message still can't be read, a listing adds a `message_unavailable` warning and reports `exhausted: false`, a thread reports `incomplete: true`, and reading the message or its attachments fails with `provider_unavailable` instead of `not_found` ([#406](https://github.com/fluxmailai/fluxmail/pull/406))
- [MCP / CLI / REST] Change the rest of an IMAP batch in one more request when Fluxmail can't find one of its messages, instead of changing each message on its own and searching folders again for every one. The messages it can't find still fail as not found ([#407](https://github.com/fluxmailai/fluxmail/pull/407))

## [0.35.0] - 2026-12-09

### Changed

- [MCP / CLI] **Breaking:** Reject a recipient whose display name has an unquoted comma, semicolon, `@` or double quote, such as `Smith, Ann <ann@example.com>`, or that ends in a comment, such as `ann@example.com (Ann)`, with `invalid_request`. Put the name in double quotes, as in `"Smith, Ann" <ann@example.com>`, and escape a double quote inside it with a backslash; see the [0.35.0 upgrade guide](https://fluxmail.ai/docs/upgrades/0.35.0/). REST users don't need to change anything ([#399](https://github.com/fluxmailai/fluxmail/pull/399))
- [REST] **Breaking:** Remove hidden HTML and invisible characters from the messages that `GET /api/v1/accounts/{accountId}/messages/{messageId}` and `GET /api/v1/accounts/{accountId}/threads/{threadId}` return, which also drops a message's style sheets and conditional comments. Add `includeHiddenContent=true` to display the mail as it was sent; see the [0.35.0 upgrade guide](https://fluxmail.ai/docs/upgrades/0.35.0/) ([#395](https://github.com/fluxmailai/fluxmail/pull/395))
- [CLI] **Breaking:** Remove hidden HTML and invisible characters from the messages that `emails get` and `threads get` print. The CLI has no option to print mail as it was sent, so a script that displays `body.html` should read the message through the REST API with `includeHiddenContent=true`; see the [0.35.0 upgrade guide](https://fluxmail.ai/docs/upgrades/0.35.0/) ([#395](https://github.com/fluxmailai/fluxmail/pull/395))
- [MCP] Remove hidden HTML and invisible characters from the mail that `get_email`, `get_email_body` and `get_thread` return, so a sender can't hide instructions for an agent in a message. Hidden HTML covers comments, `display:none` blocks and text too small to see ([#395](https://github.com/fluxmailai/fluxmail/pull/395))
- [MCP / CLI / REST] Remove invisible characters from subjects, previews, search excerpts and sender and recipient names in list and search results, and stop quoting a search match that only hidden HTML contains. IDs, addresses, folders, labels and attachment names stay as they are ([#395](https://github.com/fluxmailai/fluxmail/pull/395))
- [MCP / CLI / REST] Leave hidden HTML out of IMAP previews of HTML-only mail and out of the plain-text quote in replies and forwards ([#395](https://github.com/fluxmailai/fluxmail/pull/395))
- [MCP] Shorten the instructions an agent gets when it connects, and start them with a warning that mail and attachments are untrusted ([#395](https://github.com/fluxmailai/fluxmail/pull/395))

### Fixed

- [MCP / CLI] Reject a recipient that only part of the input would supply, such as `billing team@example.com` or `Ann <ann@example.com` with no closing bracket, instead of sending to the address Fluxmail found inside it ([#399](https://github.com/fluxmailai/fluxmail/pull/399))
- [MCP / CLI] Say how to write a recipient Fluxmail can't read, including when to put its display name in double quotes, in the `invalid_request` error ([#401](https://github.com/fluxmailai/fluxmail/pull/401))
- [MCP] Keep double quotes in the name of a recipient that `update_draft` keeps, instead of removing them ([#399](https://github.com/fluxmailai/fluxmail/pull/399))
- [MCP / CLI / REST] Keep the display name in received headers such as `Ann<ann@example.com>`, and stop splitting an address list at an escaped quote inside a quoted name ([#399](https://github.com/fluxmailai/fluxmail/pull/399))
- [CLI / REST] Accept recipients with characters such as a slash before the @, as in `billing/team@example.com`, in drafts, sends, forwards and send previews. MCP tools already accepted them ([#397](https://github.com/fluxmailai/fluxmail/pull/397))
- [MCP / CLI / REST] Finish listing IMAP folders with unread counts within about 20 seconds on servers that need one request per folder for them. Folders Fluxmail hasn't reached by then are listed without `unreadCount`, and the inbox always has its count ([#396](https://github.com/fluxmailai/fluxmail/pull/396))
- [MCP / CLI / REST] Return the matches a filtered listing or search of a large IMAP folder has already found when a later part of the folder takes the server past the page's time limit. Fluxmail used to return an empty page and find them again on the next one. A listing filtered by date now also returns its page as soon as it has one, instead of reading dates further back first ([#398](https://github.com/fluxmailai/fluxmail/pull/398))

## [0.34.2] - 2026-12-08

### Fixed

- [MCP / CLI / REST] Finish date-filtered listings and searches of large IMAP folders on Yahoo Mail, AOL Mail and other servers besides Gmail within the page's time limit, by matching dates from each message's arrival date instead of the server's search ([#388](https://github.com/fluxmailai/fluxmail/pull/388))
- [MCP / CLI / REST] Skip an IMAP folder the server can't open, as QQ Mail does for some folders, when listing several folders or reading a thread. A listing adds a `folder_unavailable` warning and reports `exhausted: false`, and a thread reports `incomplete: true`. Listing that folder on its own still fails ([#392](https://github.com/fluxmailai/fluxmail/pull/392))
- [CLI] Stop reporting a send, forward or scheduled send to a self-hosted instance as an uncertain-send error when it is retried while the earlier request with the same idempotency key is still in progress. Anonymous telemetry records these retries as `idempotency_in_progress` and sends no error report for them. The command still prints the operation with status `sending` and exits with code `3` ([#391](https://github.com/fluxmailai/fluxmail/pull/391))

## [0.34.1] - 2026-12-06

### Fixed

- [MCP / CLI / REST] Return every message an IMAP folder holds when listing it on a mail server other than Gmail, even when the server's search leaves some out or still lists messages that have left. Listings filtered by sender, recipient, subject, text, read state, star or date still depend on the server's search ([#386](https://github.com/fluxmailai/fluxmail/pull/386))

## [0.34.0] - 2026-12-04

### Changed

- [CLI / REST] Stop saving sent copies by default for new IMAP mailboxes that send through Yahoo Mail or AOL Mail, which file their own copy. An explicit `saveSent` setting still applies, and a reconnected mailbox keeps its setting ([#381](https://github.com/fluxmailai/fluxmail/pull/381))
- [CLI / REST] Add the kind of Google or Microsoft sign-in error, such as declined consent or an administrator block, to anonymous connection telemetry. Fluxmail omits the provider's error description ([#381](https://github.com/fluxmailai/fluxmail/pull/381))

### Added

- [CLI] Fill in the IMAP and SMTP servers for iCloud Mail, Yahoo Mail, AOL Mail and Fastmail addresses when `accounts add imap` leaves out `--imap-host` and `--smtp-host`, and print the servers it chose ([#381](https://github.com/fluxmailai/fluxmail/pull/381))
- [CLI] Point Gmail and Outlook.com addresses given to `accounts add imap` without servers to `accounts add gmail` or `accounts add outlook` ([#381](https://github.com/fluxmailai/fluxmail/pull/381))
- [CLI] Add `--save-sent` to `accounts add imap` to save sent copies for a Yahoo Mail or AOL Mail mailbox ([#381](https://github.com/fluxmailai/fluxmail/pull/381))
- [CLI] Accept provider names in any case in `accounts add`, accept `google` for Gmail, and print the `accounts add imap` command to use for `icloud`, `yahoo`, `aol` and `fastmail` ([#381](https://github.com/fluxmailai/fluxmail/pull/381))

### Fixed

- [CLI / REST] Say how to fix a rejected IMAP login when connecting a mailbox: the app password a known provider requires, Google or Microsoft sign-in for Gmail and Outlook servers, or the SMTP username and password when only SMTP rejected it ([#381](https://github.com/fluxmailai/fluxmail/pull/381))
- [CLI / REST] Explain declined consent, required administrator approval and Google Workspace blocks on the Google and Microsoft sign-in error page ([#381](https://github.com/fluxmailai/fluxmail/pull/381))
- [REST] Keep an IMAP mailbox's folder overrides when an administrator reconnects it by email address without its account ID ([#384](https://github.com/fluxmailai/fluxmail/pull/384))
- [MCP / CLI / REST] Keep category edits made in Outlook while Fluxmail retries adding or removing a message label ([#368](https://github.com/fluxmailai/fluxmail/pull/368))

## [0.33.2] - 2026-11-30

### Fixed

- [MCP / CLI / REST] Retry Outlook reads, token refreshes and repeatable updates after a connection reset. If Outlook completed a folder rename or attachment removal before the reset, report it as done ([#364](https://github.com/fluxmailai/fluxmail/pull/364))
- [MCP / CLI / REST] Report `rate_limited` when an IMAP account's SMTP server replies with a temporary 4xx refusal in its greeting or in response to `EHLO`, `HELO` or `LHLO`. No mail has been sent at that point, so Fluxmail retries scheduled sends after a delay ([#359](https://github.com/fluxmailai/fluxmail/pull/359))
- [MCP / CLI / REST] Skip duplicate error reports when a retry with the same idempotency key returns the same send or forward outcome. Self-hosted Fluxmail marks the replay in anonymous telemetry. A retry after a scheduled send has run can still produce an error report ([#357](https://github.com/fluxmailai/fluxmail/pull/357))
- [REST] Return `Idempotency-Replayed: true` when a delivery request reuses an idempotency key and returns the stored outcome ([#357](https://github.com/fluxmailai/fluxmail/pull/357))
- [MCP / CLI / REST] Cancel a draft's pending scheduled send when the draft is deleted through Fluxmail. The schedule used to stay pending and fail when its send time arrived ([#356](https://github.com/fluxmailai/fluxmail/pull/356))
- [MCP / CLI / REST] Save drafts and sent copies on IMAP servers that advertise a very large `APPENDLIMIT` ([#361](https://github.com/fluxmailai/fluxmail/pull/361))

## [0.33.1] - 2026-11-23

### Changed

- [MCP] Remove the unused ChatGPT description from the send card resource. The `preview_send` result's `cardNote` still tells the assistant what the card shows ([#345](https://github.com/fluxmailai/fluxmail/pull/345))
- [MCP / CLI / REST] Include a standard IMAP refusal code such as `UNAVAILABLE` in anonymous error telemetry when the server supplies one. Fluxmail omits the server's reply text ([#353](https://github.com/fluxmailai/fluxmail/pull/353))

### Fixed

- [MCP / CLI / REST] Return partial pages with a continuation token when a text search on a slow IMAP server runs out of time. Report `search_timeout` if the server still can't answer a search of the smallest range ([#346](https://github.com/fluxmailai/fluxmail/pull/346))
- [MCP / CLI / REST] Retry opening an IMAP folder once on the same connection when the server temporarily refuses to open it ([#353](https://github.com/fluxmailai/fluxmail/pull/353))
- [MCP / CLI / REST] Report a Gmail draft, message, or label deletion as successful when Gmail may have applied the first attempt and a retry finds the item gone ([#354](https://github.com/fluxmailai/fluxmail/pull/354))
- [MCP / CLI / REST] Reuse a Gmail label that already exists when moving messages or adding a label and Gmail reports a name conflict ([#354](https://github.com/fluxmailai/fluxmail/pull/354))

## [0.33.0] - 2026-11-20

### Changed

- [REST] **Breaking:** Stream Gmail and Outlook attachment downloads instead of loading the whole file into memory first. A download that fails partway, or whose content isn't the size the mailbox stated, now returns `200` and ends before its `Content-Length` instead of returning an error status. Treat a body shorter than `Content-Length` as a failed download; curl and `fetch` already do. MCP and CLI users don't need to change anything ([#339](https://github.com/fluxmailai/fluxmail/pull/339)) ([#342](https://github.com/fluxmailai/fluxmail/pull/342)) ([#343](https://github.com/fluxmailai/fluxmail/pull/343))
- [MCP] When Fluxmail offers the send card, return its note as `cardNote` beside `data` in the `preview_send` structured result instead of as a separate text block, so clients that pass only structured results to the model still see it. The note now says that repeating the details under the card is redundant ([#341](https://github.com/fluxmailai/fluxmail/pull/341))

### Added

- [MCP] Let `create_draft`, `update_draft`, `send_email` and `preview_send` attach a file from another message in the same mailbox by its `messageId` and `attachmentId` instead of base64 content. Copying an attachment this way also needs `mail.read` ([#339](https://github.com/fluxmailai/fluxmail/pull/339))

### Fixed

- [MCP / CLI / REST] Remove the Bcc header from IMAP messages with LF line endings or no blank line after the headers, such as a stored draft sent by ID, so recipients no longer see Bcc addresses ([#340](https://github.com/fluxmailai/fluxmail/pull/340))
- [MCP / CLI / REST] Use less memory when sending a large message from an IMAP mailbox ([#340](https://github.com/fluxmailai/fluxmail/pull/340))
- [CLI] Report a server response that stops partway, such as an attachment download, as `provider_unavailable` instead of invalid JSON or an internal error, so `--all` listings retry the page, and report the CLI's own deadline during a response as `request_timeout` ([#342](https://github.com/fluxmailai/fluxmail/pull/342))

## [0.32.0] - 2026-11-20

### Changed

- [MCP] **Breaking:** Keep the fields an `update_draft` call leaves out instead of clearing them, so a call that changes only the body keeps the draft's recipients, subject and attachments. Send `[]` or `""` to clear a field; see [clear draft fields explicitly](https://fluxmail.ai/docs/upgrades/0.32.0/) ([#333](https://github.com/fluxmailai/fluxmail/pull/333))
- [MCP / CLI / REST] Explain how to add a sender address that a mailbox can't send from yet: an administrator adds an Outlook or IMAP alias with `fluxmail accounts send-as add`, and a Gmail alias is added in Gmail ([#332](https://github.com/fluxmailai/fluxmail/pull/332))
- [MCP / CLI / REST] Use less memory when sending or saving a draft with large attachments from a Gmail or IMAP mailbox ([#331](https://github.com/fluxmailai/fluxmail/pull/331))
- Run the Docker image on Node.js 26 ([#328](https://github.com/fluxmailai/fluxmail/pull/328)) ([#337](https://github.com/fluxmailai/fluxmail/pull/337))
- Make `postal-mime` a peer dependency of `@fluxmail/provider-imap`, as `imapflow` and `nodemailer` are. If you install that package yourself and your package manager doesn't add peer dependencies, install `postal-mime` next to it ([#329](https://github.com/fluxmailai/fluxmail/pull/329))

### Added

- [MCP] Let stdio connections attach files from a folder and save attachments to it: the draft and send tools accept `attachmentFiles` instead of base64 content, and the new `save_attachment` tool, which needs `mail.drafts` and `mail.read`, saves an attachment there without the attachment size limit. The folder is `attachments` in the data directory, created at startup; choose another with `--attachment-dir` or turn it off with `--no-attachment-dir`. Paths outside the folder are refused, and `save_attachment` won't create hidden files ([#334](https://github.com/fluxmailai/fluxmail/pull/334))
- [MCP] Return the running Fluxmail version as `version` in `get_status` ([#332](https://github.com/fluxmailai/fluxmail/pull/332))
- [MCP] Add a note to `preview_send` results that carry a send confirmation card, saying what the card shows, so the assistant doesn't repeat the email under it ([#323](https://github.com/fluxmailai/fluxmail/pull/323))

### Fixed

- [MCP / CLI / REST] Search IMAP folders until the page's time limit instead of stopping after ten folders, so a search without a folder filter reaches every folder of a mailbox with many folders instead of returning `scan_limit` after the first ten ([#332](https://github.com/fluxmailai/fluxmail/pull/332))
- [MCP / CLI / REST] Stop searching an IMAP mailbox's folders for a thread's messages after 25 seconds, and return the messages found by then with `incomplete: true`, so `get_thread` no longer runs until MCP clients give up on the call. One search of a very large folder, or loading every message of a long thread, can still take longer on a slow server. Folders that already hold the thread, the inbox, sent and archive folders are searched first, and later pages of a thread read the messages the first page found ([#332](https://github.com/fluxmailai/fluxmail/pull/332))
- [MCP / CLI / REST] Report an IMAP image with a Content-ID and no Content-Disposition as inline, so it no longer counts for `has:attachment` ([#333](https://github.com/fluxmailai/fluxmail/pull/333))
- [MCP] Say in the `includeSnippet` description that IMAP mailboxes return previews only when it is `true` ([#332](https://github.com/fluxmailai/fluxmail/pull/332))

## [0.31.0] - 2026-11-18

### Changed

- Request the Outlook `MailboxSettings.ReadWrite` Microsoft Graph permission instead of `MailboxSettings.Read`, so Fluxmail can create and delete Outlook categories. Accounts connected earlier keep working, but need to be reauthorized before they can create or delete categories. With your own Entra app, add the permission to the app registration first ([#317](https://github.com/fluxmailai/fluxmail/pull/317))
- [MCP] Describe the `preview_send` confirmation card to ChatGPT, so it stops repeating the email in its reply ([#316](https://github.com/fluxmailai/fluxmail/pull/316))
- [MCP / CLI / REST] Fail once with the reason when the mailbox's folders rule out a move or archive for every message: a move into the archive or trash folder, a move or archive of messages already in the trash, or a trash, restore or archive on a mailbox with no folder for it. These calls used to return a result with the same bare `invalid_request` or `unsupported_capability` code for each message, and now return an error with an explanation instead. Mixed batches keep their per-message results ([#312](https://github.com/fluxmailai/fluxmail/pull/312))
- [MCP / CLI / REST] Speed up IMAP listings, searches and flag changes by reusing a connection's folder listing for a minute ([#320](https://github.com/fluxmailai/fluxmail/pull/320))

### Added

- [MCP / CLI / REST] Add `create_label` (`fluxmail labels create`, `POST /api/v1/accounts/{accountId}/labels`) and `delete_label` (`fluxmail labels delete`, `DELETE /api/v1/accounts/{accountId}/labels/{labelId}`) to create and delete Gmail labels and Outlook categories. Both need the `mail.organize` permission. Deleting a Gmail label removes it from its messages, which stay in the mailbox ([#317](https://github.com/fluxmailai/fluxmail/pull/317))
- [MCP / CLI / REST] Add `move_folder` (`fluxmail folders move`, `POST /api/v1/accounts/{accountId}/folders/{folderId}/move`) to move a folder under another folder, or to the top level. The folder keeps its name, its messages and its subfolders. It refuses a system folder, a folder an IMAP folder override uses, a destination inside the folder itself or in the trash, and a destination that already has a folder with the same name, and needs the `mail.organize` permission. In an IMAP mailbox, the folder and its subfolders get new IDs, and message IDs normally stay the same ([#319](https://github.com/fluxmailai/fluxmail/pull/319))
- [MCP / CLI / REST] Add `rename_folder` (`fluxmail folders rename`, `PATCH /api/v1/accounts/{accountId}/folders/{folderId}`) to rename a folder. The folder stays under the same parent and keeps its messages and subfolders. It refuses a system folder, a folder an IMAP folder override uses, and a name another folder has, and needs the `mail.organize` permission. In Gmail, the labels nested under the renamed label are renamed too. In an IMAP mailbox, the folder and its subfolders get new IDs, and message IDs normally stay the same ([#318](https://github.com/fluxmailai/fluxmail/pull/318))

### Fixed

- [MCP / REST] Stop saying that `delete_folder` moves a deleted Outlook folder to Deleted Items, because it doesn't appear there ([#314](https://github.com/fluxmailai/fluxmail/pull/314))
- [MCP / CLI / REST] Find IMAP mail delivered after a connection opened a folder of more than 2,000 messages ([#320](https://github.com/fluxmailai/fluxmail/pull/320))

## [0.30.0] - 2026-11-17

### Changed

- [MCP] Mark `cancel_scheduled_email` as destructive, since a canceled send goes out only if it's scheduled again. Clients that confirm destructive tools now ask before canceling ([#307](https://github.com/fluxmailai/fluxmail/pull/307))

### Added

- [MCP / CLI / REST] Add `delete_folder` (`fluxmail folders delete`, `DELETE /api/v1/accounts/{accountId}/folders/{folderId}`) to delete an empty folder. It refuses a folder that still has messages or subfolders, a system folder, and a folder an IMAP folder override uses, and needs the `mail.organize` permission. In Outlook, the deleted folder moves to Deleted Items ([#308](https://github.com/fluxmailai/fluxmail/pull/308))

## [0.29.0] - 2026-11-16

### Changed

- [MCP] Refuse a `send_email` call made without the send card when the card just sent the same message from the same mailbox in the last ten minutes; a message that differs in any part still goes out ([#293](https://github.com/fluxmailai/fluxmail/pull/293))
- [MCP] Add the reason a called tool is missing to the error's data: `permission_denied` when the connection's permissions leave it out, or `unknown_tool` when Fluxmail has no such tool ([#304](https://github.com/fluxmailai/fluxmail/pull/304))
- [CLI] Say when Fluxmail Cloud does not offer a command's tool, and fit the missing-tool message to the kind of connection ([#305](https://github.com/fluxmailai/fluxmail/pull/305))
- [MCP] Tidy the send card's layout with a lighter divider, even padding and a separate sheet for formatted mail. Hide Send when it can't be used ([#300](https://github.com/fluxmailai/fluxmail/pull/300))
- [MCP / CLI / REST] Record which body formats an email or draft had in anonymous telemetry, without message contents ([#302](https://github.com/fluxmailai/fluxmail/pull/302))

### Added

- [MCP / CLI / REST] Add `create_folder` (`fluxmail folders create`, `POST /api/v1/accounts/{accountId}/folders`) to create a folder or subfolder, and create missing parent folders; it returns the existing folder when the name is taken, and needs the `mail.organize` permission ([#303](https://github.com/fluxmailai/fluxmail/pull/303))

### Fixed

- [MCP / CLI / REST] Read IMAP body parts that servers such as Yahoo send as quoted strings, so `get_email_body`, `get_email` and `get_thread` no longer fail with `provider_unavailable` ([#292](https://github.com/fluxmailai/fluxmail/pull/292))

## [0.28.0] - 2026-11-15

### Changed

- [MCP / CLI / REST] **Breaking:** Discard saved IMAP page tokens from folder-filtered lists and searches after upgrading, and restart those searches without a token; Gmail, Outlook and IMAP searches without a folder filter need no token migration. See the [0.28.0 upgrade guide](https://fluxmail.ai/docs/upgrades/0.28.0/) ([#289](https://github.com/fluxmailai/fluxmail/pull/289))
- [MCP / CLI / REST] **Breaking:** Return `permission_denied` when a connection without `mail.send` edits or deletes an active scheduled draft; have an authorized sender cancel the schedule first, or grant `mail.send` if the connection should control outgoing mail. See the [0.28.0 upgrade guide](https://fluxmail.ai/docs/upgrades/0.28.0/) ([#277](https://github.com/fluxmailai/fluxmail/pull/277))
- Migrate the SQLite store to format 9 for send confirmation checks; stop every process sharing the store and keep the pre-upgrade backup, since 0.27.0 cannot open the migrated store. See the [0.28.0 upgrade guide](https://fluxmail.ai/docs/upgrades/0.28.0/) ([#284](https://github.com/fluxmailai/fluxmail/pull/284))
- [MCP] Tell assistants on clients that support MCP Apps to preview messages the user has not approved instead of sending them, leaving the send to the card ([#290](https://github.com/fluxmailai/fluxmail/pull/290))
- [MCP / REST] Report failed deliveries in anonymous telemetry with their error code and uncertain deliveries as `uncertain`, instead of reporting both as `account_failure` ([#276](https://github.com/fluxmailai/fluxmail/pull/276))

### Added

- [MCP] Show `preview_send` as an [email card](https://github.com/fluxmailai/fluxmail/pull/279) with a Send button, formatted body and inline images in clients that support MCP Apps, with its [redesigned layout](https://github.com/fluxmailai/fluxmail/pull/287) and sender name when known ([#288](https://github.com/fluxmailai/fluxmail/pull/288))
- [MCP] Refuse card sends when [the message changed or the same email was already sent](https://github.com/fluxmailai/fluxmail/pull/284) or scheduled ([#286](https://github.com/fluxmailai/fluxmail/pull/286))
- [MCP] Record [whether previews offer the send card, hosts load it and sends use it](https://github.com/fluxmailai/fluxmail/pull/281), along with why card sends are refused, in anonymous telemetry without message contents or delivery keys ([#286](https://github.com/fluxmailai/fluxmail/pull/286))
- [MCP] Record rejected tool argument names, validation reasons and problem counts in anonymous telemetry, without argument values or client-invented key names ([#285](https://github.com/fluxmailai/fluxmail/pull/285))

### Fixed

- [MCP / CLI / REST] Reconnect once when an IMAP server drops a connection during setup, folder listing or folder selection, and limit concurrent Outlook folder lookups to avoid throttling ([#276](https://github.com/fluxmailai/fluxmail/pull/276))
- [MCP / CLI / REST] Decode nested IMAP message bodies and attachments correctly when the server returns a parent part's MIME header ([#283](https://github.com/fluxmailai/fluxmail/pull/283))
- [MCP / CLI / REST] Match accented folder and label names in either Unicode form for searches, moves and label changes ([#289](https://github.com/fluxmailai/fluxmail/pull/289))
- [MCP] Bound PDF extraction memory so a compressed attachment cannot exhaust the server ([#275](https://github.com/fluxmailai/fluxmail/pull/275))
- [MCP / CLI / REST] Bound memory for oversized IMAP responses and avoid excessive CPU use when decoding quoted-printable or HTML mail ([#275](https://github.com/fluxmailai/fluxmail/pull/275))
- [MCP / CLI / REST] Refresh the scheduled subject and recipients after an allowed draft edit ([#277](https://github.com/fluxmailai/fluxmail/pull/277))
- [CLI] Report a busy or restricted port in `fluxmail serve` as `invalid_request` (exit code 2) or `permission_denied` (exit code 4) instead of `internal` (exit code 1), with a message that names the port and how to use another one ([#278](https://github.com/fluxmailai/fluxmail/pull/278))

## [0.27.0] - 2026-11-12

### Changed

- [MCP] Use the `full` profile, which can send mail but not permanently delete it, for `fluxmail stdio` connections started without `--profile` or `--allow`, matching Fluxmail Cloud. To keep read-only access, add `--profile read-only` as described in [Upgrade Fluxmail](https://fluxmail.ai/docs/upgrade-fluxmail) ([#270](https://github.com/fluxmailai/fluxmail/pull/270))
- [CLI / REST] Use the `full` profile, which can send mail but not permanently delete it, for API keys created without a permission profile, including keys created with only administrative capabilities. Existing keys keep their profiles. To keep a key read-only, choose `read-only` explicitly as described in [Upgrade Fluxmail](https://fluxmail.ai/docs/upgrade-fluxmail) ([#270](https://github.com/fluxmailai/fluxmail/pull/270))
- [MCP] Start the Fluxmail plugin for Claude Code and Codex with the `full` profile instead of `read-only`, so it can draft, send and organize mail but still can't permanently delete it. For read-only access, remove the plugin and add Fluxmail with `--profile read-only` as described in [Connect an MCP client](https://fluxmail.ai/docs/connect-an-mcp-client) ([#270](https://github.com/fluxmailai/fluxmail/pull/270))
- [MCP / CLI / REST] Give a list or search page 15 seconds, up from 10, before it returns the messages it has found so far, and 30 seconds, up from 15, before the call fails with `search_timeout` ([#268](https://github.com/fluxmailai/fluxmail/pull/268))
- [CLI] Wait 45 seconds, up from 30, for each request by default, and 105 seconds for mail commands on a Fluxmail Cloud profile, so a slow search fails with the server's `search_timeout` instead of `request_timeout`. Adding an IMAP mailbox uses the same 45 seconds instead of its own 35 ([#268](https://github.com/fluxmailai/fluxmail/pull/268))
- [CLI] Stop retrying a page of `emails list --all` or `emails search --all` that ran out of time, since a retry would wait the whole deadline again. Pages that fail for other provider errors are still retried ([#268](https://github.com/fluxmailai/fluxmail/pull/268))

### Added

- [MCP] Install the Fluxmail plugin from a marketplace in Claude Code (`claude plugin marketplace add fluxmailai/fluxmail`, then `claude plugin install fluxmail@fluxmail`) and Codex (`codex plugin marketplace add fluxmailai/fluxmail`, then `codex plugin add fluxmail@fluxmail`), as described in [Connect an MCP client](https://fluxmail.ai/docs/connect-an-mcp-client) ([#265](https://github.com/fluxmailai/fluxmail/pull/265))
- [MCP / CLI / REST] Add `error.message` to failed and uncertain delivery operations, so agents can tell why a send or forward didn't go out ([#260](https://github.com/fluxmailai/fluxmail/pull/260))
- [MCP / REST] Record in anonymous telemetry how long each operation spends connecting to an IMAP server and on each kind of IMAP command, such as searching and fetching ([#268](https://github.com/fluxmailai/fluxmail/pull/268))
- [MCP] Record the permission profile of `fluxmail stdio` connections in anonymous telemetry as `permission_profile` (`read-only`, `read-write`, `full` or `custom`), without the list of permissions behind a custom policy, and whether the launch chose a profile as `permission_default` ([#269](https://github.com/fluxmailai/fluxmail/pull/269))

### Fixed

- [MCP / CLI / REST] Reconnect once and retry when an IMAP server answers a folder selection with a malformed response, instead of failing with `provider_unavailable` ([#272](https://github.com/fluxmailai/fluxmail/pull/272))
- [MCP / CLI / REST] Resend a Gmail read that stalls while listing messages, so one stuck request no longer holds a list until `search_timeout` ([#267](https://github.com/fluxmailai/fluxmail/pull/267))
- [MCP / CLI / REST] Reduce delays when sending or drafting IMAP replies to large messages ([#271](https://github.com/fluxmailai/fluxmail/pull/271))
- [MCP / CLI / REST] Return an IMAP list or search page near its time limit when the server is slow to send messages, instead of reading the whole page first. The next page picks up where it stopped ([#266](https://github.com/fluxmailai/fluxmail/pull/266))

## [0.26.0] - 2026-11-09

### Changed

- [CLI / REST] Answer `not_found` when a member removes a mailbox they can't see or edits its IMAP folders, so `DELETE /api/v1/accounts/{accountId}/connection` and `PATCH /api/v1/accounts/{accountId}/imap/folders` return 404 instead of 403 and `accounts remove` exits with code 2 instead of 4 ([#247](https://github.com/fluxmailai/fluxmail/pull/247))

### Added

- [MCP] Start `fluxmail stdio` on a data directory that was never set up, list the tools its `--profile` and `--allow` permit, and answer each tool call with the setup steps ([#253](https://github.com/fluxmailai/fluxmail/pull/253))

### Fixed

- [MCP / CLI / REST] Update an IMAP draft that another mail app, such as Apple Mail, re-saves while Fluxmail reads it instead of failing with `provider_unavailable` ([#249](https://github.com/fluxmailai/fluxmail/pull/249))
- [MCP / CLI / REST] Report an IMAP server that stopped answering as `connection_timeout` and include the cause when a connection closes during a command ([#248](https://github.com/fluxmailai/fluxmail/pull/248))
- [MCP] Recognize Claude's connector, Codex and Muse's connector in anonymous telemetry instead of counting them as other clients ([#251](https://github.com/fluxmailai/fluxmail/pull/251))

## [0.25.0] - 2026-11-08

### Changed

- [CLI] **Breaking:** Let only a mailbox's owner run `accounts access`, `accounts assign` and `accounts add --reauthorize`, so administrators get `permission_denied` on other members' mailboxes; move a departing member's mailboxes with `members remove --reassign-to` instead, as described in the [0.25.0 upgrade guide](https://fluxmail.ai/docs/upgrades/0.25.0/) ([#242](https://github.com/fluxmailai/fluxmail/pull/242))
- [CLI] **Breaking:** Limit a key created with `apikey create --member` to mailboxes both the administrator and the member can read, and accept only mailboxes the administrator can read in `--account`; [replace keys you created for others](https://fluxmail.ai/docs/upgrades/0.25.0/) ([#242](https://github.com/fluxmailai/fluxmail/pull/242))
- [CLI] **Breaking:** Return each key from `apikey list` as an object in JSON and NDJSON output, with ISO timestamps, instead of a line of text; [update scripts that parse it](https://fluxmail.ai/docs/upgrades/0.25.0/) ([#243](https://github.com/fluxmailai/fluxmail/pull/243))
- [REST] **Breaking:** Restrict `PATCH /api/v1/admin/accounts/{accountId}` and reauthorization through `reauthorizeAccountId` to the mailbox's owner, treat an administrator's IMAP connection for an address that is already connected as a reauthorization, and limit administrator-created member keys to mailboxes both members can read; [use the owner routes](https://fluxmail.ai/docs/upgrades/0.25.0/) ([#242](https://github.com/fluxmailai/fluxmail/pull/242))
- Migrate the SQLite store to format 8 so Fluxmail records who created each API key, and back it up before migrating; stop every process sharing the store before upgrading, because 0.24.0 can't open a format 8 store ([#242](https://github.com/fluxmailai/fluxmail/pull/242))

### Added

- [CLI] Add `--reassign-to` to `members remove`, which hands the removed member's mailboxes to another member, records an `account.owner.reassign` audit entry for each one and revokes the keys the removed member created for others ([#242](https://github.com/fluxmailai/fluxmail/pull/242))
- [REST] Add `PATCH /api/v1/accounts/{accountId}/access` for owners to share or hand over their mailbox, and a `reassignTo` query parameter on `DELETE /api/v1/admin/members/{memberId}` ([#242](https://github.com/fluxmailai/fluxmail/pull/242))
- [CLI] Show `issuedBy=` with the creator's email address in `apikey list --format table` for keys created for another member, and mark a key disabled while its creator is suspended ([#243](https://github.com/fluxmailai/fluxmail/pull/243))
- [REST] Add `issuedByMemberId`, `issuedByEmail` and `issuedByStatus` to API key responses ([#243](https://github.com/fluxmailai/fluxmail/pull/243))
- [MCP] Add an optional `accountId` to `cancel_scheduled_email`, which returns `not_found` when the schedule belongs to another account ([#239](https://github.com/fluxmailai/fluxmail/pull/239))

### Fixed

- [MCP] Exit `fluxmail stdio` within 10 seconds when the client closes stdin or stops reading output, even while a provider call is stuck ([#237](https://github.com/fluxmailai/fluxmail/pull/237))
- [CLI] Print `none` in `connections list` for a connection with no mailboxes instead of leaving the field empty ([#243](https://github.com/fluxmailai/fluxmail/pull/243))

## [0.24.0] - 2026-11-06

### Changed

- [MCP] **Breaking:** Remove `text`, `from`, `to`, `subject`, `read`, `starred`, `hasAttachment`, `after` and `before` from `list_emails`, `search_emails` and `search_emails_batch`; write those filters into `query` as typed search, such as `from:ann@example.com is:unread after:2026-11-01`, while CLI and REST clients keep their structured filters and need no migration; [move filters into query](https://fluxmail.ai/docs/upgrades/0.24.0/) ([#231](https://github.com/fluxmailai/fluxmail/pull/231))
- [MCP] **Breaking:** Rename `get_email_body`'s `format` argument to `bodyFormat`, the name `get_email` and `get_thread` use; [rename the argument](https://fluxmail.ai/docs/upgrades/0.24.0/) ([#234](https://github.com/fluxmailai/fluxmail/pull/234))
- [MCP] **Breaking:** Reject tool arguments that the input schema does not declare, and return every invalid-argument error as an `invalid_request` tool error instead of the `Input validation error` text; send only the arguments in each tool's schema, while `list_accounts` and `get_status` still ignore extra arguments; [handle invalid arguments](https://fluxmail.ai/docs/upgrades/0.24.0/) ([#232](https://github.com/fluxmailai/fluxmail/pull/232))
- [MCP] Make `search_emails` and `search_emails_batch` other names for `list_emails` and `list_emails_batch`, with the same arguments, and stop requiring `query` on `search_emails` ([#231](https://github.com/fluxmailai/fluxmail/pull/231))
- [MCP / CLI / REST] Accept a filter set in both the typed query and a structured field, such as `in:inbox` with `folder`, when the values match, and name both in the error when they differ ([#230](https://github.com/fluxmailai/fluxmail/pull/230))
- [REST] Join search words from `query` and `text` on message list requests instead of rejecting them ([#230](https://github.com/fluxmailai/fluxmail/pull/230))

### Added

- [MCP] Add `list_emails_batch` to list or search several accounts with one typed `query` ([#231](https://github.com/fluxmailai/fluxmail/pull/231))
- [MCP / REST] Add `bcc` and `sendAt` to `forward_email` and the REST forward request, so a forward can have Bcc recipients or be scheduled like a send ([#234](https://github.com/fluxmailai/fluxmail/pull/234))
- [CLI] Add `--bcc` and `--send-at` to `emails forward` ([#234](https://github.com/fluxmailai/fluxmail/pull/234))
- [MCP] Make `accountId` optional on `get_delivery_operation` when the connection can use only one account ([#234](https://github.com/fluxmailai/fluxmail/pull/234))

### Fixed

- [MCP / CLI / REST] Load IMAP threads and drafts after another mail app re-saves or deletes one of their messages, such as an Apple Mail draft autosave, and return `not_found` when updating a draft that is gone instead of creating a new one ([#228](https://github.com/fluxmailai/fluxmail/pull/228))
- [MCP] Exit `fluxmail stdio` when the client disconnects, even after the session read IMAP mail ([#235](https://github.com/fluxmailai/fluxmail/pull/235))
- [MCP] State every annotation on `get_status`, `list_scheduled_emails` and `cancel_scheduled_email` so clients no longer treat `cancel_scheduled_email` as destructive ([#234](https://github.com/fluxmailai/fluxmail/pull/234))
- [MCP / REST] Report the provider error code, such as `not_found`, in anonymous telemetry when every failed message in a bulk change failed the same way ([#229](https://github.com/fluxmailai/fluxmail/pull/229))

## [0.23.0] - 2026-11-05

### Added

- [MCP] Add `order` to `get_thread` so `newest` returns the latest message first and pages back in time ([#224](https://github.com/fluxmailai/fluxmail/pull/224))

### Fixed

- [MCP / CLI / REST] Send a reply or forward even when an image in the quoted original fails to download, leaving that image out ([#223](https://github.com/fluxmailai/fluxmail/pull/223))
- [MCP / CLI / REST] Remove the trailing line breaks from plain-text bodies of Gmail, Outlook and IMAP messages ([#226](https://github.com/fluxmailai/fluxmail/pull/226))
- [MCP / CLI / REST] Explain that an untrusted IMAP or SMTP certificate may be self-signed or missing its intermediate certificates ([#225](https://github.com/fluxmailai/fluxmail/pull/225))

## [0.22.0] - 2026-11-04

### Changed

- [MCP / CLI / REST] Quote the original message below the new text when a draft, send or preview uses `replyToMessageId` ([#214](https://github.com/fluxmailai/fluxmail/pull/214))

### Added

- [MCP / REST] Add `quoteOriginal` and `timeZone` to draft, send and preview requests so a reply can leave out the quote or date it in another time zone ([#214](https://github.com/fluxmailai/fluxmail/pull/214))
- [CLI] Add `--no-quote` and `--time-zone` to `emails send`, `emails preview`, `drafts create` and `drafts update` ([#214](https://github.com/fluxmailai/fluxmail/pull/214))
- [MCP / REST] Return the time zone used for quoted replies as `timeZone` in `get_status` and `GET /api/v1/status` ([#214](https://github.com/fluxmailai/fluxmail/pull/214))
- Add the `mail.time_zone` setting, also set with `FLUXMAIL_TIME_ZONE`, which defaults to the computer's time zone ([#214](https://github.com/fluxmailai/fluxmail/pull/214))
- [MCP / CLI / REST] Mark the original message answered after a reply, or forwarded after a forward, on IMAP accounts so mail apps show it ([#215](https://github.com/fluxmailai/fluxmail/pull/215))

### Fixed

- [MCP / CLI / REST] Explain untrusted IMAP and SMTP server certificates, such as a self-signed Proton Mail Bridge certificate, and link to the fix instead of returning a generic provider error ([#212](https://github.com/fluxmailai/fluxmail/pull/212))
- [MCP / CLI / REST] Search large IMAP folders in ranges, newest first, so a slow server returns the matches found so far with a page token instead of timing out ([#213](https://github.com/fluxmailai/fluxmail/pull/213))
- [MCP / CLI / REST] Load IMAP message previews for a whole page in one request so lists and searches with previews no longer come back incomplete on slow servers ([#211](https://github.com/fluxmailai/fluxmail/pull/211))
- Update `hono`, `@hono/node-server` and `smol-toml` to releases that fix published security advisories ([#196](https://github.com/fluxmailai/fluxmail/pull/196))

## [0.21.1] - 2026-11-03

### Fixed

- [MCP / CLI / REST] Search IMAP folders for up to 10 thread message IDs at once so loading a long thread no longer times out on servers with slow header search ([#208](https://github.com/fluxmailai/fluxmail/pull/208))
- [MCP / CLI / REST] Report mail servers that offer only unsupported TLS versions with a `tls_version` reason in anonymous telemetry instead of `other` ([#206](https://github.com/fluxmailai/fluxmail/pull/206))

## [0.21.0] - 2026-11-02

### Changed

- [MCP / CLI / REST] Apply read, unread, star, label, archive, move, trash, and restore actions to multiple Gmail or IMAP messages in one provider request, run Gmail trash, restore, and delete four messages at a time, and report every message in a batch as uncertain when the batch fails after the provider may have changed some of them ([#203](https://github.com/fluxmailai/fluxmail/pull/203))
- [MCP / CLI / REST] Include the fixed reason a search query was rejected in anonymous telemetry, without the query text ([#203](https://github.com/fluxmailai/fluxmail/pull/203))

### Added

- [CLI] Connect the CLI to Fluxmail Cloud with `fluxmail login --cloud` in a browser, or with `--api-key` for scripts, and run mail commands, `fluxmail status`, and `fluxmail accounts list` against it ([#202](https://github.com/fluxmailai/fluxmail/pull/202))

### Fixed

- [MCP / REST] Upgrade Zod to 4.6.6 or later to fix memory exhaustion when validating oversized arrays ([#197](https://github.com/fluxmailai/fluxmail/pull/197))

## [0.20.0] - 2026-10-31

### Changed

- [MCP / CLI] Link update notices to the upgrade guide, which covers backups and compatibility checks ([#188](https://github.com/fluxmailai/fluxmail/pull/188))

### Added

- [MCP] Report a newer Fluxmail version through `get_status` on stdio connections so agents can tell users when an update is available ([#187](https://github.com/fluxmailai/fluxmail/pull/187))
- [MCP / CLI / REST] Check for a newer Fluxmail version when `fluxmail serve` starts and every 7 days, log each new version once, and report it to administrators through `get_status` and `GET /api/v1/status` ([#188](https://github.com/fluxmailai/fluxmail/pull/188))

### Fixed

- [MCP / CLI / REST] Report IMAP connection errors using provider failure flags so DNS and TLS failures do not incorrectly ask users to reconnect ([#184](https://github.com/fluxmailai/fluxmail/pull/184))
- [MCP / CLI / REST] Report temporarily refused IMAP and SMTP logins as `rate_limited` when the server supplies a temporary failure code ([#186](https://github.com/fluxmailai/fluxmail/pull/186))
- [MCP / REST] Name the search filters an account can't run in `data.unsupportedSearchOptions` on the error ([#185](https://github.com/fluxmailai/fluxmail/pull/185))
- [MCP / REST] Return `data.reason: "search_timeout"` and advice to narrow the search when a search reaches its 15-second deadline ([#187](https://github.com/fluxmailai/fluxmail/pull/187))

## [0.19.1] - 2026-10-30

### Fixed

- [MCP / CLI / REST] Parse recipient addresses correctly when sending through Gmail or SMTP by upgrading Nodemailer to 10.2.1 ([#178](https://github.com/fluxmailai/fluxmail/pull/178))
- [MCP / CLI / REST] Download attachments whose names contain unpaired UTF-16 surrogates instead of failing ([#180](https://github.com/fluxmailai/fluxmail/pull/180))
- [REST] Send `X-Content-Type-Options: nosniff` with each attachment download ([#180](https://github.com/fluxmailai/fluxmail/pull/180))

## [0.19.0] - 2026-10-28

### Changed

- [MCP] **Breaking:** Enforce the string and recipient limits published in tool schemas; keep IDs and label or destination folder names within 512 characters, search strings within 2,048, thread page tokens within 1,024, subjects within 998, attachment metadata within 255, and each recipient list within 100 entries of at most 512 characters; [update MCP arguments](https://fluxmail.ai/docs/upgrades/0.19.0/), while CLI and REST clients need no migration ([#170](https://github.com/fluxmailai/fluxmail/pull/170))
- [MCP] **Breaking:** Require `after` and `before` filters to use plain `YYYY-MM-DD` dates; trim surrounding whitespace and omit blank filters before calling `list_emails`, `search_emails`, or `search_emails_batch` ([#170](https://github.com/fluxmailai/fluxmail/pull/170))
- [MCP] **Breaking:** Limit `messageIds` to 100 entries, counting duplicates; deduplicate IDs and split larger changes into batches of at most 100 ([#170](https://github.com/fluxmailai/fluxmail/pull/170))

### Added

- [MCP] Submit user-approved feedback with `send_feedback` over HTTP or stdio, including an optional confirmed reply address and diagnostics; no mail permissions or active subscription are required, and administrators can disable submissions independently of telemetry ([#173](https://github.com/fluxmailai/fluxmail/pull/173))

## [0.18.0] - 2026-10-27

### Changed

- [CLI / REST] Report Outlook OAuth as `built-in` when no custom Microsoft Entra app is configured, including after removing a stored override; hosted connections still require a custom app ([#166](https://github.com/fluxmailai/fluxmail/pull/166))
- [MCP] Clarify tool titles and descriptions, explicitly mark read-only tools as non-destructive, and mark tools that do not send mail as closed-world ([#168](https://github.com/fluxmailai/fluxmail/pull/168))

### Added

- [CLI] Connect Outlook locally with Fluxmail's built-in Microsoft Entra app without registering an app; use `fluxmail accounts add outlook --local` when a public URL is configured ([#166](https://github.com/fluxmailai/fluxmail/pull/166))
- [MCP / CLI / REST] Read threading headers on request with `get_email.includeHeaders`, `fluxmail emails get --include-headers`, or `includeHeaders=true` on the REST message route ([#168](https://github.com/fluxmailai/fluxmail/pull/168))
- [MCP] Accept attachment `contentId` and `disposition` in `create_draft`, `update_draft`, `preview_send`, and `send_email` to embed inline images referenced by `cid:` in HTML ([#168](https://github.com/fluxmailai/fluxmail/pull/168))

### Fixed

- [MCP / CLI / REST] Identify provider request timeouts in errors and anonymous telemetry without exposing provider messages ([#167](https://github.com/fluxmailai/fluxmail/pull/167))
- [MCP / CLI / REST] Speed up Outlook bulk moves and permanent deletion, limit bulk changes to four concurrent requests, and wait for in-flight changes to finish before returning an error ([#167](https://github.com/fluxmailai/fluxmail/pull/167))

## [0.17.1] - 2026-10-26

### Fixed

- [MCP / CLI / REST] Speed up IMAP listings and searches by fetching message metadata in batches, reducing round trips and keeping fetched results when a batch passes the search deadline ([#164](https://github.com/fluxmailai/fluxmail/pull/164))

## [0.17.0] - 2026-10-26

### Changed

- [MCP] **Breaking:** Return JSON-RPC error `-32602` for unknown tools and tools omitted by permissions over HTTP and stdio; handle protocol errors as well as `isError` tool results, while invalid arguments for registered tools still return tool results; [update MCP error handling](https://fluxmail.ai/docs/upgrades/0.17.0/) ([#161](https://github.com/fluxmailai/fluxmail/pull/161))
- [MCP] **Breaking:** Return legacy HTTP MCP responses as SSE instead of JSON; custom HTTP clients must accept and parse `text/event-stream` as well as `application/json`, while stdio, CLI, and REST clients need no response-format migration; [update HTTP response parsing](https://fluxmail.ai/docs/upgrades/0.17.0/) ([#161](https://github.com/fluxmailai/fluxmail/pull/161))
- Advance the SQLite store to format 7 for MCP OAuth connections; stop all processes sharing the store and back up the installation before upgrading, and restore that backup for rollback; [prepare existing installations](https://fluxmail.ai/docs/upgrades/0.17.0/) ([#158](https://github.com/fluxmailai/fluxmail/pull/158))
- [MCP] Record the client's reported name and version, client category, and MCP protocol version in anonymous connection and operation telemetry ([#161](https://github.com/fluxmailai/fluxmail/pull/161))

### Added

- [MCP] Support MCP 2026-07-28 over HTTP and stdio, including requests without an initialization handshake, while retaining legacy protocol support ([#161](https://github.com/fluxmailai/fluxmail/pull/161))
- [MCP] Sign in HTTP clients with OAuth and choose their mail permissions and mailboxes in the browser; use HTTPS or a loopback public URL, with existing API keys still supported ([#158](https://github.com/fluxmailai/fluxmail/pull/158))
- [CLI] List, restrict, and revoke MCP OAuth connections with `fluxmail connections list`, `fluxmail connections accounts`, and `fluxmail connections revoke` ([#158](https://github.com/fluxmailai/fluxmail/pull/158))
- [REST] List, restrict, and revoke your own MCP OAuth connections, and let administrators list and revoke other members' connections ([#158](https://github.com/fluxmailai/fluxmail/pull/158))

### Fixed

- [MCP / CLI / REST] Keep IMAP listings within the search deadline by fetching unread counts only when listing folders ([#155](https://github.com/fluxmailai/fluxmail/pull/155))
- [CLI] Retry each page of an `--all` email listing up to twice after provider-unavailable or request-timeout errors ([#155](https://github.com/fluxmailai/fluxmail/pull/155))
- [MCP] Treat blank string filters as unset in `list_emails`, `search_emails`, and `search_emails_batch` ([#162](https://github.com/fluxmailai/fluxmail/pull/162))
- [MCP / CLI / REST] Identify provider argument rejections and include the configured size limit when an attachment is too large to download ([#162](https://github.com/fluxmailai/fluxmail/pull/162))

## [0.16.0] - 2026-10-21

### Changed

- [MCP] **Breaking:** Replace `modify_emails` with one tool per action: `mark_emails_read`, `mark_emails_unread`, `star_emails`, `unstar_emails`, `archive_emails`, `move_emails`, `add_labels`, `remove_labels`, `trash_emails`, `restore_emails`, and `delete_emails`; clients see the new tools the next time they list tools, but prompts, scripts, and tool allowlists that name `modify_emails` must call the tool for the action instead, keep `accountId`, `messageIds`, `folder`, and `labels`, and drop `action`; [see the MCP tool reference](https://fluxmail.ai/docs/tools/) ([#151](https://github.com/fluxmailai/fluxmail/pull/151))
- [MCP] Mark only `move_emails`, `trash_emails`, and `delete_emails` as destructive, because Spam folders and the trash delete mail automatically and permanent deletion cannot be undone ([#151](https://github.com/fluxmailai/fluxmail/pull/151))
- [MCP] Run the Claude Code plugin from dependencies pinned by a lockfile and installed into Claude Code's plugin data directory instead of resolving them with npx; the first start needs network access and can take a few minutes ([#149](https://github.com/fluxmailai/fluxmail/pull/149))

### Fixed

- [MCP / CLI / REST] Fix garbled Gmail message bodies that contain UTF-8 text under a single-byte charset header such as ISO-8859-1 ([#150](https://github.com/fluxmailai/fluxmail/pull/150))

## [0.15.0] - 2026-10-16

### Changed

- Require Node.js 22.22 or later and drop support for Node.js 20; upgrade Node.js before installing this release, while Docker installations need no changes; [upgrade Node.js](https://fluxmail.ai/docs/upgrades/0.15.0/) ([#144](https://github.com/fluxmailai/fluxmail/pull/144))
- [MCP / CLI / REST] Add the provider, failing step, fixed failure reason, provider HTTP status, and network error code to anonymous telemetry for failed mail operations ([#146](https://github.com/fluxmailai/fluxmail/pull/146))

### Fixed

- Fix startup failures after installing Fluxmail with npm 12, which skips dependency install scripts ([#144](https://github.com/fluxmailai/fluxmail/pull/144))
- [MCP / CLI / REST] Return the IMAP folders a search already finished when a later folder passes the search time limit, instead of failing the whole search ([#145](https://github.com/fluxmailai/fluxmail/pull/145))
- [MCP / CLI / REST] Report Gmail requests that lack Gmail permission as `auth_expired` and mark the account for reconnection ([#145](https://github.com/fluxmailai/fluxmail/pull/145))
- [CLI / REST] Reject a Google connection when the Gmail permission was cleared on the consent screen and ask to connect again with it selected ([#145](https://github.com/fluxmailai/fluxmail/pull/145))
- [CLI] Cancel interactive prompts on Ctrl+D as well as Ctrl+C ([#145](https://github.com/fluxmailai/fluxmail/pull/145))

## [0.14.0] - 2026-10-16

Only the breaking entries for the interfaces you use apply. A REST-only integration, for example, does not need the stdio, attachment, or IMAP setup migrations.

### Changed

- [MCP] **Breaking:** Start `fluxmail stdio` read-only when it has no `--profile` or `--allow`; add the profile each client needs, such as `--profile full`, to its stdio arguments; [choose stdio profiles before upgrading](https://fluxmail.ai/docs/upgrades/0.14.0/) ([#130](https://github.com/fluxmailai/fluxmail/pull/130))
- [CLI / REST] **Breaking:** Create API keys with the `read-only` profile when no permissions are given; pass `--profile` to `fluxmail apikey create` or `permissionProfile` to `POST /api/v1/me/api-keys` for broader access, while existing keys keep their profiles; [create keys with the access they need](https://fluxmail.ai/docs/upgrades/0.14.0/) ([#130](https://github.com/fluxmailai/fluxmail/pull/130))
- [MCP / REST] **Breaking:** Remove permanent deletion from the `full` profile, including existing API keys, stdio connections, and MCP bundle installations that use it; add `--allow mail.delete` to `--profile full` for clients that permanently delete mail, while CLI commands are unaffected; [restore permanent deletion](https://fluxmail.ai/docs/upgrades/0.14.0/) ([#130](https://github.com/fluxmailai/fluxmail/pull/130))
- [MCP] **Breaking:** Return inline PNG, JPEG, GIF, and WebP attachments from `download_attachment` as `image` content and UTF-8 text attachments as resource `text`, including attachment resource reads; read those fields instead of base64 `blob` for those types; [update attachment readers](https://fluxmail.ai/docs/upgrades/0.14.0/) ([#139](https://github.com/fluxmailai/fluxmail/pull/139))
- [CLI] **Breaking:** Choose the `fluxmail accounts add imap` security mode from the port when `--imap-security` or `--smtp-security` is omitted, using `tls` on ports 993 and 465 and `starttls` on other ports; pass `--imap-security tls` for implicit TLS on another IMAP port; [set the security mode explicitly](https://fluxmail.ai/docs/upgrades/0.14.0/) ([#137](https://github.com/fluxmailai/fluxmail/pull/137))
- [MCP / REST] Name the missing capabilities and the command that enables them in permission errors, and tell MCP agents which actions are disabled for the connection ([#130](https://github.com/fluxmailai/fluxmail/pull/130))
- [MCP] Remove server and tool instructions that told agents to avoid other tools and email connectors ([#139](https://github.com/fluxmailai/fluxmail/pull/139))
- [MCP] Name the Claude Code plugin Fluxmail Self-Hosted ([#138](https://github.com/fluxmailai/fluxmail/pull/138))
- [CLI / REST] Add setup stage, timeout, request duration, HTTP status, and failure category to anonymous account setup telemetry ([#136](https://github.com/fluxmailai/fluxmail/pull/136))

### Added

- [MCP] Extract text from inline PDF attachments in `download_attachment`, including Chinese, Japanese, and Korean PDFs with predefined encodings, and read later page ranges with `pages` ([#139](https://github.com/fluxmailai/fluxmail/pull/139))
- [MCP] Add a title and read-only, destructive, and idempotent hints to every tool ([#139](https://github.com/fluxmailai/fluxmail/pull/139))
- [MCP] Make `accountId` optional in `download_attachment` when exactly one account is connected ([#139](https://github.com/fluxmailai/fluxmail/pull/139))
- [MCP] Add a permission profile setting to the MCP bundle that defaults to `full` and keeps a saved choice ([#130](https://github.com/fluxmailai/fluxmail/pull/130)) ([#134](https://github.com/fluxmailai/fluxmail/pull/134))
- [CLI] Accept `--allow` with `--profile` to add capabilities to a profile ([#130](https://github.com/fluxmailai/fluxmail/pull/130))
- [CLI / REST] Return a request ID with account setup errors and record it in local server logs ([#136](https://github.com/fluxmailai/fluxmail/pull/136))

### Fixed

- [CLI] Wait 5 seconds past the server's 30-second connection test in `fluxmail accounts add imap` so it reports the server's result instead of a request timeout ([#135](https://github.com/fluxmailai/fluxmail/pull/135))
- [CLI / REST] Stop waiting for an SMTP greeting after 10 seconds and suggest checking the security mode when an IMAP or SMTP TLS setting does not match the port ([#137](https://github.com/fluxmailai/fluxmail/pull/137))
- [MCP] Return the attachment URI as text to clients that use an MCP protocol version older than 2025-06-18 ([#139](https://github.com/fluxmailai/fluxmail/pull/139))

## [0.13.0] - 2026-10-08

### Changed

- [MCP / CLI] Stop delivering scheduled mail from stdio sessions; run `fluxmail serve` or `fluxmail scheduled run` against the same data directory to keep delivery running; [update stdio-only installations](https://fluxmail.ai/docs/sending-and-retries/#keep-scheduled-delivery-running) ([#125](https://github.com/fluxmailai/fluxmail/pull/125))
- Advance the SQLite store to format 6 for persistent retry deadlines; stop all processes sharing the store and back it up before upgrading, and restore that backup for rollback; [prepare existing installations](https://fluxmail.ai/docs/upgrade-fluxmail/) ([#125](https://github.com/fluxmailai/fluxmail/pull/125))
- Use `ghcr.io/fluxmailai/fluxmail` for Docker images and `io.github.fluxmailai/fluxmail` in the MCP Registry after the repository move ([#126](https://github.com/fluxmailai/fluxmail/pull/126))
- [CLI] Record safe stdio startup failure reasons, filesystem error codes, and selection categories in anonymous telemetry without collecting paths, credentials, or option values ([#122](https://github.com/fluxmailai/fluxmail/pull/122))

### Added

- [CLI] Add `fluxmail scheduled run` to process scheduled delivery for the whole local instance without starting HTTP or MCP ([#125](https://github.com/fluxmailai/fluxmail/pull/125))

### Fixed

- [MCP / CLI / REST] Preserve scheduled-send retry delays across worker restarts, discover schedules created by other processes, and renew delivery claims during slow sends ([#125](https://github.com/fluxmailai/fluxmail/pull/125))
- [MCP / CLI / REST] Drain active HTTP requests, scheduled deliveries, and license refreshes before closing the store on shutdown, and keep HTTP MCP operations running after clients disconnect ([#125](https://github.com/fluxmailai/fluxmail/pull/125))

## [0.12.0] - 2026-10-05

### Changed

- [MCP / CLI / REST] Label anonymous telemetry as self-hosted and send grouped operational error reports using safe error codes; [turn telemetry off](https://fluxmail.ai/docs/configuration/) to disable both ([#118](https://github.com/churichard/fluxmail/pull/118))

### Added

- [MCP] Add a Claude Code plugin that starts the matching stable Fluxmail release with read-only permissions; enable telemetry by default and honor existing opt-outs ([#114](https://github.com/churichard/fluxmail/pull/114)) ([#120](https://github.com/churichard/fluxmail/pull/120))

### Fixed

- [MCP / CLI] Select the sole local profile for stdio when it has a custom name and the active profile is remote or missing, and name the selected profile in login instructions ([#113](https://github.com/churichard/fluxmail/pull/113))
- [MCP] Accept `null` for optional tool inputs and treat it as omission so clients that require explicit values can call tools without unused filters or draft fields ([#116](https://github.com/churichard/fluxmail/pull/116))

## [0.11.2] - 2026-10-02

### Changed

- [CLI] Record successful stdio startup or the phase that failed in anonymous telemetry without collecting option values or error messages ([#110](https://github.com/churichard/fluxmail/pull/110))

### Fixed

- [MCP / CLI] Keep stdio connected to the local profile when the active CLI instance is remote ([#110](https://github.com/churichard/fluxmail/pull/110))
- [CLI] Validate stdio permissions and local login before opening the store, report invalid permission options as `invalid_request`, and close resources when startup fails ([#110](https://github.com/churichard/fluxmail/pull/110))
- [MCP / CLI / REST] Enforce Outlook attachment size limits on downloaded bytes so overstated Graph metadata does not reject valid files ([#111](https://github.com/churichard/fluxmail/pull/111))
- [MCP / CLI / REST] Read Outlook inline attachment metadata with the correct Microsoft Graph field selection ([#111](https://github.com/churichard/fluxmail/pull/111))
- [MCP / CLI / REST] Reduce temporary copies for Gmail attachments and release unused Outlook response bodies after sends and attachment uploads ([#111](https://github.com/churichard/fluxmail/pull/111))

## [0.11.1] - 2026-09-28

### Fixed

- [MCP] Fix tool output schemas so strict clients can call Fluxmail tools ([#107](https://github.com/churichard/fluxmail/pull/107))

## [0.11.0] - 2026-09-25

### Changed

- [MCP] **Breaking:** Pass `idempotencyKey` to `send_email` and `forward_email`, read the delivery operation instead of a sent message, and use `get_delivery_operation` to check its status; [update MCP send clients before upgrading](https://fluxmail.ai/docs/upgrades/0.11.0/) ([#98](https://github.com/churichard/fluxmail/pull/98))
- [CLI] **Breaking:** Pass `--idempotency-key` to `emails send` and `emails forward`, read the delivery operation instead of a sent message, and use `emails delivery-status` to check its status; [update CLI send commands before upgrading](https://fluxmail.ai/docs/upgrades/0.11.0/) ([#98](https://github.com/churichard/fluxmail/pull/98))
- [REST] **Breaking:** Read a delivery operation instead of a sent message from send and forward requests, retain `Idempotency-Key`, and use the delivery status endpoint to check the outcome; [update REST send clients before upgrading](https://fluxmail.ai/docs/upgrades/0.11.0/) ([#98](https://github.com/churichard/fluxmail/pull/98))
- [MCP / CLI / REST] **Breaking:** Read `succeededIds`, `failed`, and `uncertainIds` instead of `modified` from bulk message actions, and keep each request to 100 distinct message IDs; [update bulk action clients before upgrading](https://fluxmail.ai/docs/upgrades/0.11.0/) ([#98](https://github.com/churichard/fluxmail/pull/98))
- [MCP] **Breaking:** Follow pages from `get_thread`, use `get_email_body` to continue truncated bodies, and set `inline` to embed attachment bytes; [update MCP readers before upgrading](https://fluxmail.ai/docs/upgrades/0.11.0/) ([#98](https://github.com/churichard/fluxmail/pull/98))
- [CLI] **Breaking:** Parse the default JSON envelope instead of command text, and handle the new exit codes for input, partial, access, and provider errors; [update CLI scripts before upgrading](https://fluxmail.ai/docs/upgrades/0.11.0/) ([#98](https://github.com/churichard/fluxmail/pull/98))
- Advance stored data from format 3 to 5 for delivery operations; stop processes that share the data directory and back it up before upgrading because older releases cannot open the migrated store; [prepare existing installations](https://fluxmail.ai/docs/upgrades/0.11.0/) ([#98](https://github.com/churichard/fluxmail/pull/98))
- [MCP / CLI / REST] Keep email operations available for seven days after a paid plan lowers mailbox or member limits below current usage, and prevent new additions until usage fits the plan ([#104](https://github.com/churichard/fluxmail/pull/104))
- Record the plan and mailbox and member totals when the MCP server starts, using `other` for unrecognized plan names; [review the anonymous telemetry settings](https://fluxmail.ai/docs/configuration/) ([#102](https://github.com/churichard/fluxmail/pull/102))
- [MCP] Guide agents to keep plain-text email paragraphs on one line when drafting or forwarding messages ([#101](https://github.com/churichard/fluxmail/pull/101))

### Added

- [MCP / CLI / REST] Fetch drafts and preview recipients and sender details before sending ([#98](https://github.com/churichard/fluxmail/pull/98))

### Fixed

- [MCP / CLI / REST] Reuse proxy connections for Gmail API requests and Google sign-in to avoid repeated tunnels during searches ([#99](https://github.com/churichard/fluxmail/pull/99))
- [MCP / CLI / REST] Send the proxy hostname during TLS negotiation with an HTTPS Google proxy so it can select the correct certificate ([#100](https://github.com/churichard/fluxmail/pull/100))

## [0.10.0] - 2026-09-23

### Changed

- Record whether a local OAuth connection used the browser redirect, a pasted callback URL, or timed out in anonymous telemetry ([#91](https://github.com/churichard/fluxmail/pull/91))

### Added

- [CLI] Finish Gmail and Outlook account connections from a browser on another computer by pasting the callback URL into the waiting terminal ([#91](https://github.com/churichard/fluxmail/pull/91))
- [MCP / CLI / REST] Add optional search context excerpts to Gmail, Outlook, and IMAP results, with match and availability statuses ([#92](https://github.com/churichard/fluxmail/pull/92))

### Fixed

- [MCP / CLI / REST] Save IMAP drafts with multiline bodies on strict servers and show the server's rejection reason when an IMAP command fails ([#93](https://github.com/churichard/fluxmail/pull/93))

## [0.9.0] - 2026-09-16

### Changed

- Advance stored data to format 3 for send-as identities; stop processes that share the data directory and keep the migration backup because older Fluxmail releases cannot open the upgraded store; [prepare existing installations before upgrading](https://fluxmail.ai/docs/upgrades/0.9.0/) ([#88](https://github.com/churichard/fluxmail/pull/88))
- Require custom provider authors to return `MessageSearchPage.exhausted` from `EmailProvider.listMessages`; set it only after the provider has examined the full requested scope, and [update custom providers before upgrading](https://fluxmail.ai/docs/upgrades/0.9.0/) ([#89](https://github.com/churichard/fluxmail/pull/89))
- [MCP / CLI / REST] Bound searches with a soft time budget and hard deadline, return resumable pages at safe boundaries, and report whether each requested scope is exhausted ([#89](https://github.com/churichard/fluxmail/pull/89))

### Added

- [MCP / CLI / REST] Expose available send-as identities and accept an available sender for draft, forward, immediate send, and scheduled send operations ([#88](https://github.com/churichard/fluxmail/pull/88))
- [CLI / REST] Configure send-as addresses for Outlook and IMAP accounts while Gmail continues to use provider-managed identities ([#88](https://github.com/churichard/fluxmail/pull/88))
- [MCP / CLI / REST] Add multi-account search through MCP `search_emails_batch`, CLI `emails search-batch`, and REST `POST /api/v1/messages/search`, with per-account pagination, partial failures, and optional message previews ([#89](https://github.com/churichard/fluxmail/pull/89))

### Fixed

- [MCP / CLI / REST] Keep slow searches resumable without skipping or repeating messages, and preserve successful account results when another account fails ([#89](https://github.com/churichard/fluxmail/pull/89))
- [MCP / CLI / REST] Keep IMAP attachment IDs stable and treat them as opaque values when downloading attachments ([#89](https://github.com/churichard/fluxmail/pull/89))

## [0.8.1] - 2026-09-14

### Fixed

- [CLI] Recreate the missing `local` instance profile when logging in to an existing local instance ([#85](https://github.com/churichard/fluxmail/pull/85))
- [CLI] Reject `fluxmail setup` on an already configured instance and point at login instead ([#85](https://github.com/churichard/fluxmail/pull/85))
- [CLI] Clarify the missing-instance error and align `instances` table output ([#85](https://github.com/churichard/fluxmail/pull/85))

## [0.8.0] - 2026-09-01

### Changed

- Relicense Fluxmail under the [Elastic License 2.0](https://github.com/churichard/fluxmail/blob/main/LICENSE.md), which permits use, modification, and redistribution but does not permit circumventing license key functionality or offering Fluxmail as a hosted service ([#80](https://github.com/churichard/fluxmail/pull/80))
- Record the mailbox provider, OAuth flow, OAuth application kind, and installation mailbox counts in anonymous telemetry, and report the browser callback that finishes a hosted connection as `completeHostedConnection`; [turn telemetry off](https://fluxmail.ai/docs/configuration/) to opt out ([#83](https://github.com/churichard/fluxmail/pull/83))

### Fixed

- [CLI] Fail `fluxmail accounts add gmail` and `fluxmail accounts add outlook` before printing a connection link when `FLUXMAIL_PUBLIC_URL` selects the hosted flow without a suitable OAuth application, and offer `--local` ([#82](https://github.com/churichard/fluxmail/pull/82))
- [CLI / REST] Name `FLUXMAIL_PUBLIC_URL` in hosted Gmail and Outlook connection errors so the setting that selected the flow is clear ([#82](https://github.com/churichard/fluxmail/pull/82))

## [0.7.0] - 2026-07-25

Only the breaking entries for the interfaces you use apply. An MCP-only integration, for example, does not need the CLI or REST migrations.

### Changed

- [CLI] **Breaking:** CLI users must replace `--unread-only` with `--read false`, replace `--starred-only` with `--starred true`, pass a boolean to `--has-attachment`, treat `--text` as literal text, use typed syntax for `emails search`, and discard existing page tokens; [update CLI commands before upgrading](https://fluxmail.ai/docs/upgrades/0.7.0/) ([#76](https://github.com/churichard/fluxmail/pull/76))
- [MCP] **Breaking:** MCP clients must replace the `unreadOnly` and `starredOnly` search arguments with `read` and `starred`, treat `list_emails.text` as literal text, use typed syntax for `search_emails.query`, and discard existing page tokens; [update MCP clients before upgrading](https://fluxmail.ai/docs/upgrades/0.7.0/) ([#76](https://github.com/churichard/fluxmail/pull/76))
- [REST] **Breaking:** REST clients must replace the `unreadOnly` and `starredOnly` message query parameters with `read` and `starred`, treat `text` as literal text, and discard existing page tokens; [update REST requests before upgrading](https://fluxmail.ai/docs/upgrades/0.7.0/) ([#76](https://github.com/churichard/fluxmail/pull/76))
- **Breaking:** Custom provider authors must handle `EmailQuery.read` and `EmailQuery.starred` instead of `unreadOnly` and `starredOnly`, treat `text` as literal text, add the required `Capabilities.search` field, and support both values for every advertised boolean filter; [update custom providers before upgrading](https://fluxmail.ai/docs/upgrades/0.7.0/) ([#76](https://github.com/churichard/fluxmail/pull/76))
- [MCP / CLI / REST] Reject unsupported search filters and provider-native queries before CLI, MCP, or REST requests reach a built-in or custom provider ([#77](https://github.com/churichard/fluxmail/pull/77))

### Added

- [MCP / CLI / REST] Add typed portable search syntax to CLI `emails search`, MCP `search_emails`, and the REST `query` parameter, with parser diagnostics in MCP and REST results ([#76](https://github.com/churichard/fluxmail/pull/76))
- [MCP / CLI / REST] Apply portable search normalization and capability checks consistently across CLI, MCP, REST, and email providers ([#76](https://github.com/churichard/fluxmail/pull/76))
- [MCP / CLI / REST] Add signed, query-bound page tokens that expire after one hour, plus provider-aware filtered pagination with incomplete-page metadata and canonical attachment checks ([#76](https://github.com/churichard/fluxmail/pull/76))

## [0.6.1] - 2026-07-23

### Fixed

- Stop local IMAP CLI commands from hanging after completion ([#72](https://github.com/churichard/fluxmail/pull/72))

## [0.6.0] - 2026-07-21

### Changed

- **Breaking:** replace `config.env` and automatic working-directory dotenv loading with typed `config.toml` deployment settings and encrypted OAuth and license records in SQLite; [back up the data directory and migrate existing configuration](https://fluxmail.ai/docs/upgrades/0.6.0/) before starting Fluxmail 0.6.0 ([#69](https://github.com/churichard/fluxmail/pull/69))
- **Breaking:** replace `fluxmail config set`, `unset`, and `list` with `config init`, `config show`, `config migrate`, and focused `oauth` commands; update scripts and integrations before upgrading ([#69](https://github.com/churichard/fluxmail/pull/69))
- **Breaking:** advance shared stores to format 2 and remove the public `config.env` and dotenv mutation helpers; do not open an upgraded store with an older release, and migrate package consumers to the typed configuration APIs ([#69](https://github.com/churichard/fluxmail/pull/69))
- **Breaking:** add the required `listLabels` method to the public `EmailProvider` interface; custom provider implementations must add the method before upgrading to `@fluxmail/core` 0.6.0 ([#66](https://github.com/churichard/fluxmail/pull/66))
- Reduce the paid license grace period after lease expiration from 21 days to 7 days ([#67](https://github.com/churichard/fluxmail/pull/67))

### Added

- Add CLI workflows for listing, searching, drafting, sending, forwarding, organizing, and scheduling email, plus attachment downloads ([#66](https://github.com/churichard/fluxmail/pull/66))
- Add Gmail user labels and Outlook categories across providers, MCP, REST, and the CLI ([#66](https://github.com/churichard/fluxmail/pull/66))
- Add authenticated REST operations for viewing, configuring, and resetting Google and Microsoft OAuth applications ([#69](https://github.com/churichard/fluxmail/pull/69))
- Add bounded, redacted local error logs with configurable destinations, rotation, and the `fluxmail logs` command ([#68](https://github.com/churichard/fluxmail/pull/68))
- Add daily update notices to interactive CLI commands with command-line and environment opt-outs ([#65](https://github.com/churichard/fluxmail/pull/65))
- Add `_FILE` environment variables for the encryption key, OAuth client secrets, and license key ([#69](https://github.com/churichard/fluxmail/pull/69))

### Fixed

- Preserve existing Microsoft OAuth scopes during refresh and retry invalid passwords in interactive CLI login ([#66](https://github.com/churichard/fluxmail/pull/66))
- Keep configuration updates in sync across running processes and preserve the OAuth application used by existing and in-flight account connections ([#69](https://github.com/churichard/fluxmail/pull/69))
- Ignore missing Gmail labels during removal instead of failing the whole modification ([#66](https://github.com/churichard/fluxmail/pull/66))

## [0.5.0] - 2026-07-18

### Changed

- **Breaking:** require member authentication for every instance, remove `FLUXMAIL_AUTH=none`, revoke legacy API keys during migration, and require a backup to return to an older version; [back up the data directory and claim the instance](https://fluxmail.ai/docs/upgrades/0.5.0/) before reconnecting clients ([#58](https://github.com/churichard/fluxmail/pull/58))
- **Breaking:** replace the `Account` fields `ownerId`, `sharingMode`, `sharedMemberIds`, and `memberId` with `ownerMemberId`, `sharedWithAll`, and `grantedMemberIds`; update API clients to use the new fields ([#58](https://github.com/churichard/fluxmail/pull/58))
- **Breaking:** make the CLI use named local or remote instances for administration, and require a logged-in local session before starting stdio MCP ([#58](https://github.com/churichard/fluxmail/pull/58))
- Record CLI, MCP, and REST operations with one anonymous telemetry schema that excludes arguments, request data, identifiers, and error messages ([#55](https://github.com/churichard/fluxmail/pull/55))

### Added

- Add password login, member sessions, enrollment and reset flows, member status controls, scoped API keys, mailbox access grants, and append-only security audits ([#58](https://github.com/churichard/fluxmail/pull/58))
- Add instance setup, login, logout, instance switching, session management, and member administration commands to the CLI ([#58](https://github.com/churichard/fluxmail/pull/58))
- Add member and session authentication, self-service mailbox and API key management, and administrative member and audit operations to the REST API ([#58](https://github.com/churichard/fluxmail/pull/58))
- Use Fluxmail's built-in Desktop Google OAuth app for local Gmail connections while keeping custom clients available for local and hosted setups ([#56](https://github.com/churichard/fluxmail/pull/56))

### Fixed

- Keep the Google OAuth client that issued each stored Gmail refresh token so existing accounts continue to refresh after an app configuration change ([#60](https://github.com/churichard/fluxmail/pull/60))
- Serialize shared database migrations, stored configuration writes, and encryption key creation to protect concurrent Fluxmail processes ([#59](https://github.com/churichard/fluxmail/pull/59))

## [0.4.1] - 2026-07-17

### Changed

- Point package and registry metadata at `churichard/fluxmail`, with container images at `ghcr.io/churichard/fluxmail` ([#53](https://github.com/churichard/fluxmail/pull/53))

## [0.4.0] - 2026-07-16

### Changed

- **Breaking:** require every new mailbox, API key, and stdio connection to name a member; existing memberless API keys become management-only credentials and can no longer read mail ([#34](https://github.com/churichard/fluxmail/pull/34))
- **Breaking:** identify a mailbox by its email address across providers; on first startup, keep the Gmail connection when duplicates exist, or otherwise keep the oldest connection, and remove the other duplicates ([#34](https://github.com/churichard/fluxmail/pull/34))
- **Breaking:** exclude Spam and Trash from queries that omit `folder` or use `folder: "all"`; query either folder directly to include those messages ([#49](https://github.com/churichard/fluxmail/pull/49))
- **Breaking:** add required `sharingMode` and `sharedMemberIds` fields to `Account`, replace its deprecated `memberId` field with `ownerId`, and add required `supplementalCapabilities` to `PermissionPolicy` ([#34](https://github.com/churichard/fluxmail/pull/34))
- **Breaking:** require an authenticated key with `admin.accounts` for `POST /auth/connections`, even when `FLUXMAIL_AUTH=none`, and require HTTPS for remote administrative requests ([#44](https://github.com/churichard/fluxmail/pull/44))
- Require mailbox owners to reassign or delete their mailboxes before removing the member ([#34](https://github.com/churichard/fluxmail/pull/34))
- Separate mail permissions from the `admin.accounts`, `admin.api_keys`, and `admin.license` capabilities ([#44](https://github.com/churichard/fluxmail/pull/44))

### Added

- Add Microsoft 365 and Outlook.com support through Microsoft Graph, including local PKCE and hosted OAuth flows ([#40](https://github.com/churichard/fluxmail/pull/40))
- Add a JSON REST API at `/api/v1` with an OpenAPI 3.1 schema, raw attachment downloads, and stored idempotency results for sends and forwards ([#41](https://github.com/churichard/fluxmail/pull/41))
- Add authenticated administrative REST endpoints for mailbox connections, API keys, and license activation, with explicit capabilities and audit records ([#44](https://github.com/churichard/fluxmail/pull/44))
- Add member roles, private and shared mailbox access, selected-member sharing, and mailbox allowlists for API keys and stdio connections ([#34](https://github.com/churichard/fluxmail/pull/34))

### Fixed

- Check Outlook attachment metadata before downloading content when a size limit is active, avoiding unnecessary buffering for oversized files ([#42](https://github.com/churichard/fluxmail/pull/42))
- Preserve the separate Trash and Archive permissions in Outlook move operations, including moves that use Microsoft folder aliases ([#43](https://github.com/churichard/fluxmail/pull/43))
- Prevent hosted Microsoft OAuth responses from forwarding connection credentials through the HTTP referrer ([#43](https://github.com/churichard/fluxmail/pull/43))
- Stop a pending IMAP connection immediately when its provider closes during setup ([#49](https://github.com/churichard/fluxmail/pull/49))

[Unreleased]: https://github.com/fluxmailai/fluxmail/compare/v0.38.0...HEAD
[0.4.0]: https://github.com/churichard/fluxmail/compare/v0.3.0...v0.4.0
[0.4.1]: https://github.com/churichard/fluxmail/compare/v0.4.0...v0.4.1
[0.5.0]: https://github.com/churichard/fluxmail/compare/v0.4.1...v0.5.0
[0.6.0]: https://github.com/churichard/fluxmail/compare/v0.5.0...v0.6.0
[0.6.1]: https://github.com/churichard/fluxmail/compare/v0.6.0...v0.6.1
[0.7.0]: https://github.com/churichard/fluxmail/compare/v0.6.1...v0.7.0
[0.8.0]: https://github.com/churichard/fluxmail/compare/v0.7.0...v0.8.0
[0.8.1]: https://github.com/churichard/fluxmail/compare/v0.8.0...v0.8.1
[0.9.0]: https://github.com/churichard/fluxmail/compare/v0.8.1...v0.9.0
[0.10.0]: https://github.com/churichard/fluxmail/compare/v0.9.0...v0.10.0
[0.11.0]: https://github.com/churichard/fluxmail/compare/v0.10.0...v0.11.0
[0.11.1]: https://github.com/churichard/fluxmail/compare/v0.11.0...v0.11.1
[0.11.2]: https://github.com/churichard/fluxmail/compare/v0.11.1...v0.11.2
[0.12.0]: https://github.com/churichard/fluxmail/compare/v0.11.2...v0.12.0
[0.13.0]: https://github.com/fluxmailai/fluxmail/compare/v0.12.0...v0.13.0
[0.14.0]: https://github.com/fluxmailai/fluxmail/compare/v0.13.0...v0.14.0
[0.15.0]: https://github.com/fluxmailai/fluxmail/compare/v0.14.0...v0.15.0
[0.16.0]: https://github.com/fluxmailai/fluxmail/compare/v0.15.0...v0.16.0
[0.17.0]: https://github.com/fluxmailai/fluxmail/compare/v0.16.0...v0.17.0
[0.17.1]: https://github.com/fluxmailai/fluxmail/compare/v0.17.0...v0.17.1
[0.18.0]: https://github.com/fluxmailai/fluxmail/compare/v0.17.1...v0.18.0
[0.19.0]: https://github.com/fluxmailai/fluxmail/compare/v0.18.0...v0.19.0
[0.19.1]: https://github.com/fluxmailai/fluxmail/compare/v0.19.0...v0.19.1
[0.20.0]: https://github.com/fluxmailai/fluxmail/compare/v0.19.1...v0.20.0
[0.21.0]: https://github.com/fluxmailai/fluxmail/compare/v0.20.0...v0.21.0
[0.21.1]: https://github.com/fluxmailai/fluxmail/compare/v0.21.0...v0.21.1
[0.22.0]: https://github.com/fluxmailai/fluxmail/compare/v0.21.1...v0.22.0
[0.23.0]: https://github.com/fluxmailai/fluxmail/compare/v0.22.0...v0.23.0
[0.24.0]: https://github.com/fluxmailai/fluxmail/compare/v0.23.0...v0.24.0
[0.25.0]: https://github.com/fluxmailai/fluxmail/compare/v0.24.0...v0.25.0
[0.26.0]: https://github.com/fluxmailai/fluxmail/compare/v0.25.0...v0.26.0
[0.27.0]: https://github.com/fluxmailai/fluxmail/compare/v0.26.0...v0.27.0
[0.28.0]: https://github.com/fluxmailai/fluxmail/compare/v0.27.0...v0.28.0
[0.29.0]: https://github.com/fluxmailai/fluxmail/compare/v0.28.0...v0.29.0
[0.30.0]: https://github.com/fluxmailai/fluxmail/compare/v0.29.0...v0.30.0
[0.31.0]: https://github.com/fluxmailai/fluxmail/compare/v0.30.0...v0.31.0
[0.32.0]: https://github.com/fluxmailai/fluxmail/compare/v0.31.0...v0.32.0
[0.33.0]: https://github.com/fluxmailai/fluxmail/compare/v0.32.0...v0.33.0
[0.33.1]: https://github.com/fluxmailai/fluxmail/compare/v0.33.0...v0.33.1
[0.33.2]: https://github.com/fluxmailai/fluxmail/compare/v0.33.1...v0.33.2
[0.34.0]: https://github.com/fluxmailai/fluxmail/compare/v0.33.2...v0.34.0
[0.34.1]: https://github.com/fluxmailai/fluxmail/compare/v0.34.0...v0.34.1
[0.34.2]: https://github.com/fluxmailai/fluxmail/compare/v0.34.1...v0.34.2
[0.35.0]: https://github.com/fluxmailai/fluxmail/compare/v0.34.2...v0.35.0
[0.35.1]: https://github.com/fluxmailai/fluxmail/compare/v0.35.0...v0.35.1
[0.35.2]: https://github.com/fluxmailai/fluxmail/compare/v0.35.1...v0.35.2
[0.36.0]: https://github.com/fluxmailai/fluxmail/compare/v0.35.2...v0.36.0
[0.37.0]: https://github.com/fluxmailai/fluxmail/compare/v0.36.0...v0.37.0
[0.37.1]: https://github.com/fluxmailai/fluxmail/compare/v0.37.0...v0.37.1
[0.37.2]: https://github.com/fluxmailai/fluxmail/compare/v0.37.1...v0.37.2
[0.37.3]: https://github.com/fluxmailai/fluxmail/compare/v0.37.2...v0.37.3
[0.37.4]: https://github.com/fluxmailai/fluxmail/compare/v0.37.3...v0.37.4
[0.38.0]: https://github.com/fluxmailai/fluxmail/compare/v0.37.4...v0.38.0
