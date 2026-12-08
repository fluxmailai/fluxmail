---
title: 'get_email_body'
description: 'Read a bounded portion of one email body. Use nextOffset to continue. Hidden HTML and invisible characters are removed.'
updated: '2026-07-15'
---

<!-- This page is generated from the MCP tool definitions. Run pnpm docs:generate to update it. -->

Read a bounded portion of one email body. Use nextOffset to continue. Hidden HTML and invisible characters are removed.

## Permissions

Required capabilities: `mail.read`.

## Inputs

| Name | Required | Type | Details |
| --- | --- | --- | --- |
| `accountId` | No | `string` or `null` | Account to operate on. Optional when exactly one account is connected. Minimum length: 1. Maximum length: 512. |
| `messageId` | Yes | `string` | Minimum length: 1. Maximum length: 512. |
| `bodyFormat` | Yes | `text` or `html` | The body part to read |
| `offset` | No | `integer` or `null` | Minimum: 0. |
| `maxChars` | No | `integer` or `null` | Minimum: 1. Maximum: 50000. |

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
    "messageId": {
      "type": "string",
      "minLength": 1,
      "maxLength": 512
    },
    "bodyFormat": {
      "type": "string",
      "enum": [
        "text",
        "html"
      ],
      "description": "The body part to read"
    },
    "offset": {
      "anyOf": [
        {
          "type": "integer",
          "minimum": 0
        },
        {
          "type": "null"
        }
      ]
    },
    "maxChars": {
      "anyOf": [
        {
          "type": "integer",
          "minimum": 1,
          "maximum": 50000
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "messageId",
    "bodyFormat"
  ],
  "$schema": "http://json-schema.org/draft-07/schema#",
  "additionalProperties": false
}
```

</details>
