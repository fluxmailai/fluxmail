---
title: 'get_thread'
description: 'Read a page of messages in an email thread, with at most 50,000 body characters per page. In an IMAP mailbox, finding the replies means searching each folder. When that search runs out of time or a folder can''t be opened, the result has the messages found so far and incomplete is true.'
updated: '2026-07-15'
---

<!-- This page is generated from the MCP tool definitions. Run pnpm docs:generate to update it. -->

Read a page of messages in an email thread, with at most 50,000 body characters per page. In an IMAP mailbox, finding the replies means searching each folder. When that search runs out of time or a folder can't be opened, the result has the messages found so far and incomplete is true.

## Permissions

Required capabilities: `mail.read`.

## Inputs

| Name | Required | Type | Details |
| --- | --- | --- | --- |
| `accountId` | No | `string` or `null` | Account to operate on. Optional when exactly one account is connected. Minimum length: 1. Maximum length: 512. |
| `threadId` | Yes | `string` | Minimum length: 1. Maximum length: 512. |
| `pageSize` | No | `integer` or `null` | Messages per page, from 1 to 25. Defaults to 10. Minimum: 1. Maximum: 25. |
| `pageToken` | No | `string` or `null` | Minimum length: 1. Maximum length: 1024. |
| `bodyFormat` | No | `text` or `html` or `both` or `none` or `null` | None |
| `order` | No | `oldest` or `newest` or `null` | oldest (default) starts with the first message; newest starts with the latest message and pages back in time |

<details>
<summary>JSON input schema</summary>

```json
{
  "type": "object",
  "properties": {
    "accountId": {
      "description": "Account to operate on. Optional when exactly one account is connected.",
      "anyOf": [
        {
          "type": "string",
          "minLength": 1,
          "maxLength": 512
        },
        {
          "type": "null"
        }
      ]
    },
    "threadId": {
      "type": "string",
      "minLength": 1,
      "maxLength": 512
    },
    "pageSize": {
      "description": "Messages per page, from 1 to 25. Defaults to 10.",
      "anyOf": [
        {
          "type": "integer",
          "minimum": 1,
          "maximum": 25
        },
        {
          "type": "null"
        }
      ]
    },
    "pageToken": {
      "anyOf": [
        {
          "type": "string",
          "minLength": 1,
          "maxLength": 1024
        },
        {
          "type": "null"
        }
      ]
    },
    "bodyFormat": {
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "text",
            "html",
            "both",
            "none"
          ]
        },
        {
          "type": "null"
        }
      ]
    },
    "order": {
      "description": "oldest (default) starts with the first message; newest starts with the latest message and pages back in time",
      "anyOf": [
        {
          "type": "string",
          "enum": [
            "oldest",
            "newest"
          ]
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "threadId"
  ],
  "$schema": "http://json-schema.org/draft-07/schema#",
  "additionalProperties": false
}
```

</details>
