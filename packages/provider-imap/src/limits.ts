export const POSTAL_OPTIONS = { maxNestingDepth: 100, maxHeadersSize: 2 * 1024 * 1024 } as const;

const IMAP_LITERAL_BYTES = 256 * 1024 * 1024;
const IMAP_LINE_BYTES = 64 * 1024 * 1024;
/**
 * Size limits for each IMAP connection. imapflow buffers a whole literal, line or response before
 * the provider sees it, and defaults to 1 GiB per literal and 2 GiB per response, so a broken or
 * hostile server could make the process hold gigabytes. A literal fits a whole message well above
 * what mail servers accept, because sending a draft and reading a message without a body
 * structure fetch the full source. A line fits an unranged SEARCH reply for millions of messages.
 * imapflow counts line bytes toward the response, so the response limit exceeds both.
 */
export const IMAP_PARSER_LIMITS = {
  maxLiteralSize: IMAP_LITERAL_BYTES,
  maxLineLength: IMAP_LINE_BYTES,
  maxResponseSize: Math.max(IMAP_LITERAL_BYTES, IMAP_LINE_BYTES) + 1024 * 1024,
} as const;
