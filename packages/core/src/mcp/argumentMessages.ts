import { argumentIssueReason, type InvalidArgumentReason } from './invalidArguments.js';
import { branches, isSchema, MAX_PATH_STEPS, type JsonSchema } from './jsonSchema.js';
import { SHARED_TOOL_INPUT_SCHEMAS } from './tools.generated.js';
import { sharedToolTarget, type SharedToolName } from './tools.js';

/**
 * Error messages for tool arguments that do not match a tool's input schema. Self-hosted Fluxmail
 * and Cloud both pass {@link argumentIssueMessage} to their validator, so an agent reads the same
 * explanation from either product, and a wording change reaches Cloud with its next
 * `@fluxmail/core` update.
 */

/**
 * A validator issue as a Zod 4 error map receives it, while the validator still holds the rejected
 * value. Every field but `code` is optional, so issues from other validators can be adapted to it.
 */
export interface ArgumentMessageIssue {
  readonly code: string;
  readonly path?: readonly PropertyKey[];
  /** The rejected value. `undefined` means the call left the argument out. */
  readonly input?: unknown;
  /** What kind of value a size limit applies to, such as `number`, `string` or `array`. */
  readonly origin?: string;
  /** The type an `invalid_type` issue wanted. */
  readonly expected?: string;
  readonly minimum?: unknown;
  readonly maximum?: unknown;
  readonly inclusive?: boolean;
  /** Whether a size limit asks for exactly that size. */
  readonly exact?: boolean;
  /** The allowed values of an `invalid_value` issue. */
  readonly values?: readonly unknown[];
  readonly format?: string;
  /** The regular expression a `regex` format issue wanted, as its source text. */
  readonly pattern?: unknown;
  readonly prefix?: unknown;
  readonly suffix?: unknown;
  readonly includes?: unknown;
  readonly divisor?: unknown;
  /** The issues of each alternative an `invalid_union` issue tried. */
  readonly errors?: readonly (readonly UnionAlternativeIssue[])[];
}

interface UnionAlternativeIssue {
  readonly code: string;
  readonly expected?: string;
  readonly path?: readonly PropertyKey[];
}

type ArgumentHints = Partial<Record<InvalidArgumentReason, string>>;

/**
 * Advice added after an argument's message for one tool, keyed by tool, argument path and the
 * `invalid_reason` telemetry reports. A path names nested arguments with dots and array items with
 * `[]`, as in `attachments[].filename`. Keep each hint to one sentence about what to do instead.
 */
export const SHARED_ARGUMENT_HINTS = {
  get_thread: {
    // Agents often pass the 100 that list_emails and search_emails accept, then retry with a
    // smaller page and never read the rest of the thread.
    pageSize: { too_big: 'Pass nextPageToken as pageToken to read more' },
  },
} as const satisfies Partial<Record<SharedToolName, Record<string, ArgumentHints>>>;

/**
 * Explain an argument a call to `tool` got wrong, or return `undefined` to keep the validator's
 * own message. Pass it to Zod as the error map of the tool's parse, as in
 * `schema.safeParse(input, { error: (issue) => argumentIssueMessage(tool, issue) })`, so a message
 * a schema sets for its own check still wins. Messages never repeat the rejected value.
 *
 * `inputSchema` is the JSON Schema the client was shown for the tool, read to name both ends of a
 * range. Without it, a shared tool or alias uses the shared schema, and any other tool's message
 * names only the bound it broke.
 */
export function argumentIssueMessage(
  tool: string,
  issue: ArgumentMessageIssue,
  inputSchema?: Record<string, unknown>,
): string | undefined {
  const target = sharedToolTarget(tool);
  const schema =
    inputSchema ?? (Object.hasOwn(SHARED_TOOL_INPUT_SCHEMAS, target) ? SHARED_TOOL_INPUT_SCHEMAS[target] : undefined);
  const message = describe(schema, issue);
  if (!message) return undefined;
  const hint = hintFor(target, issue);
  return hint ? `${message}. ${hint}` : message;
}

function hintPath(path: readonly PropertyKey[]): string {
  return path.map((step, index) => (typeof step === 'number' ? '[]' : `${index ? '.' : ''}${String(step)}`)).join('');
}

function hintFor(tool: string, issue: ArgumentMessageIssue): string | undefined {
  if (!issue.path?.length || !Object.hasOwn(SHARED_ARGUMENT_HINTS, tool)) return undefined;
  const byPath: Record<string, ArgumentHints> = SHARED_ARGUMENT_HINTS[tool as keyof typeof SHARED_ARGUMENT_HINTS];
  const path = hintPath(issue.path);
  if (!Object.hasOwn(byPath, path)) return undefined;
  return byPath[path]?.[argumentIssueReason(issue.code, issue.input === undefined)];
}

/** The schemas the tool advertises for the argument at `path`, with their branches. */
function advertisedSchemas(inputSchema: JsonSchema | undefined, path: readonly PropertyKey[]): JsonSchema[] {
  if (!isSchema(inputSchema) || path.length > MAX_PATH_STEPS) return [];
  let candidates = branches(inputSchema);
  for (const step of path) {
    candidates = candidates
      .map((schema) => {
        if (typeof step === 'number') return schema.items;
        const { properties } = schema;
        const name = String(step);
        return isSchema(properties) && Object.hasOwn(properties, name) ? properties[name] : undefined;
      })
      .filter(isSchema)
      .flatMap((schema) => branches(schema));
    if (!candidates.length) return [];
  }
  return candidates;
}

/**
 * Both bounds of the argument's advertised range, when the advertised bound on the failing side is
 * the one the validator enforced. A product can enforce a limit of its own, and its message then
 * names only that limit.
 */
function advertisedRange(
  inputSchema: JsonSchema | undefined,
  issue: ArgumentMessageIssue,
  lower: string,
  upper: string,
): readonly [number, number] | undefined {
  if (!issue.path || issue.inclusive === false) return undefined;
  const big = issue.code === 'too_big';
  const enforced = Number(big ? issue.maximum : issue.minimum);
  for (const schema of advertisedSchemas(inputSchema, issue.path)) {
    const low = schema[lower];
    const high = schema[upper];
    if (typeof low !== 'number' || typeof high !== 'number') continue;
    if ((big ? high : low) === enforced) return [low, high];
  }
  return undefined;
}

function count(amount: unknown, noun: string): string {
  return `${String(amount)} ${noun}${Number(amount) === 1 ? '' : 's'}`;
}

function sizeMessage(inputSchema: JsonSchema | undefined, issue: ArgumentMessageIssue): string | undefined {
  const big = issue.code === 'too_big';
  const bound = big ? issue.maximum : issue.minimum;
  if (typeof bound !== 'number' && typeof bound !== 'bigint') return undefined;
  const most = big ? 'most' : 'least';
  // oxlint-disable-next-line typescript/switch-exhaustiveness-check -- The default case covers a missing origin.
  switch (issue.origin) {
    case 'number':
    case 'int':
    case 'bigint': {
      const range = advertisedRange(inputSchema, issue, 'minimum', 'maximum');
      if (range) return `must be from ${range[0]} to ${range[1]}`;
      if (issue.inclusive === false) return `must be ${big ? 'less' : 'more'} than ${String(bound)}`;
      return `must be at ${most} ${String(bound)}`;
    }
    case 'string': {
      if (issue.exact) return `must be exactly ${count(bound, 'character')}`;
      if (!big && Number(bound) === 1) return 'must not be empty';
      const range = advertisedRange(inputSchema, issue, 'minLength', 'maxLength');
      if (range) return `must be from ${range[0]} to ${range[1]} characters`;
      return `must be at ${most} ${count(bound, 'character')}`;
    }
    case 'array':
    case 'set': {
      if (issue.exact) return `must have exactly ${count(bound, 'item')}`;
      if (!big && Number(bound) === 1) return 'must not be empty';
      const range = advertisedRange(inputSchema, issue, 'minItems', 'maxItems');
      if (range) return `must have from ${range[0]} to ${range[1]} items`;
      return `must have at ${most} ${count(bound, 'item')}`;
    }
    default:
      return undefined;
  }
}

const TYPE_NAMES: Readonly<Record<string, string>> = {
  string: 'a string',
  number: 'a number',
  int: 'a whole number',
  bigint: 'a whole number',
  boolean: 'a boolean',
  array: 'an array',
  object: 'an object',
  null: 'null',
};

/** What the call sent instead, named by its JSON type, never by its value. */
function receivedType(input: unknown): string {
  if (input === null) return 'null';
  if (Array.isArray(input)) return 'an array';
  const type = typeof input;
  return Object.hasOwn(TYPE_NAMES, type) ? TYPE_NAMES[type]! : 'another type';
}

function expectedType(expected: string | undefined): string | undefined {
  return expected && Object.hasOwn(TYPE_NAMES, expected) ? TYPE_NAMES[expected] : undefined;
}

function typeMessage(issue: ArgumentMessageIssue): string | undefined {
  const expected = expectedType(issue.expected);
  if (!expected) return undefined;
  // A fraction sent where a whole number belongs is already a number.
  if (issue.expected === 'int' && typeof issue.input === 'number') return `must be ${expected}`;
  return `must be ${expected}, not ${receivedType(issue.input)}`;
}

function either(items: readonly string[]): string {
  return items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`;
}

function quoted(value: unknown): string {
  return typeof value === 'bigint' ? String(value) : (JSON.stringify(value) ?? String(value));
}

/** A union whose alternatives each failed only on their type, such as a string or an array. */
function unionMessage(issue: ArgumentMessageIssue): string | undefined {
  const expected = new Set<string>();
  for (const alternative of issue.errors ?? []) {
    const [only, ...rest] = alternative;
    if (!only || rest.length || only.path?.length || only.code !== 'invalid_type') return undefined;
    const name = expectedType(only.expected);
    if (!name) return undefined;
    expected.add(name);
  }
  if (expected.size < 2) return undefined;
  return `must be ${either([...expected])}, not ${receivedType(issue.input)}`;
}

const FORMATS: Readonly<Record<string, string>> = {
  email: 'an email address',
  url: 'a URL',
  uuid: 'a UUID',
  guid: 'a UUID',
  datetime: 'an ISO 8601 date and time, such as 2026-01-31T09:00:00Z',
  date: 'a date in YYYY-MM-DD form',
  time: 'a time in HH:MM:SS form',
  base64: 'base64 text',
  base64url: 'base64url text',
};

function formatMessage(issue: ArgumentMessageIssue): string | undefined {
  const { format } = issue;
  if (format && Object.hasOwn(FORMATS, format)) return `must be ${FORMATS[format]}`;
  // oxlint-disable-next-line typescript/switch-exhaustiveness-check -- The default case covers a missing format.
  switch (format) {
    case 'regex':
      return typeof issue.pattern === 'string' ? `must match the pattern ${issue.pattern}` : undefined;
    case 'starts_with':
      return typeof issue.prefix === 'string' ? `must start with ${quoted(issue.prefix)}` : undefined;
    case 'ends_with':
      return typeof issue.suffix === 'string' ? `must end with ${quoted(issue.suffix)}` : undefined;
    case 'includes':
      return typeof issue.includes === 'string' ? `must include ${quoted(issue.includes)}` : undefined;
    default:
      return undefined;
  }
}

function describe(inputSchema: JsonSchema | undefined, issue: ArgumentMessageIssue): string | undefined {
  const missing = issue.input === undefined;
  switch (issue.code) {
    case 'invalid_type':
      return missing ? 'is required' : typeMessage(issue);
    case 'invalid_union':
      return missing ? 'is required' : unionMessage(issue);
    case 'invalid_value': {
      if (missing) return 'is required';
      const values = issue.values ?? [];
      if (!values.length) return undefined;
      return values.length === 1 ? `must be ${quoted(values[0])}` : `must be one of ${either(values.map(quoted))}`;
    }
    case 'too_big':
    case 'too_small':
      return sizeMessage(inputSchema, issue);
    case 'invalid_format':
      return formatMessage(issue);
    case 'not_multiple_of':
      return typeof issue.divisor === 'number' ? `must be a multiple of ${issue.divisor}` : undefined;
    default:
      return undefined;
  }
}
