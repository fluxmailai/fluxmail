import type { EmailAddress } from './types.js';

const ADDRESS = /^[^\s<>,;@]+@[^\s<>,;@]+$/;

/**
 * Parse an RFC 5322 address list from a received message's header ("Ann <a@x.com>, b@y.com") into
 * structured addresses. Header parsing is lenient so real-world headers still read; use
 * parseSingleAddress for addresses a caller gives as recipients or senders.
 */
export function parseAddressList(raw: string | undefined): EmailAddress[] {
  if (!raw) return [];
  const out: EmailAddress[] = [];
  let depth = 0;
  let inQuotes = false;
  let escaped = false;
  let current = '';
  const flush = () => {
    const addr = parseHeaderAddress(current.trim());
    if (addr) out.push(addr);
    current = '';
  };
  for (const ch of raw) {
    if (escaped) escaped = false;
    else if (inQuotes && ch === '\\') escaped = true;
    else if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch === '(') depth++;
    else if (!inQuotes && ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && !inQuotes && depth === 0) flush();
    else current += ch;
  }
  flush();
  return out;
}

function parseHeaderAddress(raw: string): EmailAddress | null {
  if (!raw) return null;
  const exact = parseSingleAddress(raw);
  if (exact) return exact;
  const angled = raw.match(/^\s*(?:"?([^"]*)"?\s+)?<([^>]+)>\s*$/);
  if (angled?.[2]) {
    const name = angled[1]?.trim();
    const email = angled[2].trim();
    if (!ADDRESS.test(email)) return null;
    return { email, ...(name ? { name } : {}) };
  }
  if ((raw.match(/@/g) ?? []).length !== 1) return null;
  const bare = raw.match(/[^\s<>,;@]+@[^\s<>,;@]+/);
  if (bare) return { email: bare[0] };
  return null;
}

/** Whether an address a caller gave is one address, with nothing such as a group name or comment attached. */
function isInputAddress(email: string): boolean {
  // A quoted local part, such as "a:b"@example.com, may hold the punctuation a group name or comment would use.
  return ADDRESS.test(email) && !/[():\\]/.test(email.replace(/^"(?:[^"\\]|\\.)*"(?=@)/, ''));
}

/**
 * Write an address as a recipient or sender argument that parseSingleAddress reads back as the same address.
 * A display name is quoted when it needs to be, and a line break in it becomes a space.
 */
export function formatAddressArgument(address: EmailAddress): string {
  const name = address.name?.replace(/[\r\n]+/g, ' ');
  if (!name) return address.email;
  const plain = name === name.trim() && !/[<>",;@:()[\]\\]/.test(name);
  return plain ? `${name} <${address.email}>` : `"${name.replace(/[\\"]/g, '\\$&')}" <${address.email}>`;
}

/** Tells a caller how to write a recipient that parseSingleAddress rejected. */
export const ADDRESS_FORMAT_HINT =
  'Give one address per recipient, such as ann@example.com or Ann Smith <ann@example.com>. ' +
  'If the name contains a comma, semicolon, @, angle bracket or double quote, put it in double quotes and put a ' +
  'backslash before each double quote or backslash inside it, as in "Smith, Ann" <ann@example.com>.';

/**
 * Parse one recipient or sender address a caller gave: either the whole string is the address
 * ("ann@example.com"), or a display name is followed by one address in angle brackets
 * ("Ann <ann@example.com>", '"Smith, Ann" <ann@example.com>'). Anything else returns null, so
 * mail never goes to an address taken from part of what the caller wrote.
 */
export function parseSingleAddress(raw: string): EmailAddress | null {
  const value = raw.trim();
  if (!value || /[\r\n]/.test(value)) return null;
  if (!/[<>]/.test(value)) return isInputAddress(value) ? { email: value } : null;

  let name: string;
  let rest: string;
  if (value.startsWith('"')) {
    const quoted = value.match(/^"((?:[^"\\]|\\.)*)"/);
    if (!quoted) return null;
    name = quoted[1]!.replace(/\\(.)/g, '$1').trim();
    rest = value.slice(quoted[0].length);
  } else {
    const open = value.indexOf('<');
    if (open < 0) return null;
    name = value.slice(0, open).trim();
    // A comma, semicolon or second address would mean more than one recipient; quote a name that needs them.
    if (/[<>",;]/.test(name)) return null;
    rest = value.slice(open);
  }

  const angled = rest.match(/^\s*<([^<>]*)>$/);
  if (!angled) return null;
  const email = angled[1]!.trim();
  if (!isInputAddress(email)) return null;
  if (!value.startsWith('"') && name.includes('@') && name.toLowerCase() !== email.toLowerCase()) return null;
  return { email, ...(name ? { name } : {}) };
}
