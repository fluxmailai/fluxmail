import { describe, expect, it } from 'vitest';
import {
  argumentIssueMessage,
  INVALID_ARGUMENT_REASONS,
  SHARED_ARGUMENT_HINTS,
  SHARED_TOOL_NAMES,
  sharedTool,
  type ArgumentMessageIssue,
  type SharedToolName,
} from '../src/mcp/index.js';

type JsonSchema = Record<string, unknown>;

function isSchema(value: unknown): value is JsonSchema {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** The schemas a shared tool advertises at a hint path such as `attachments[].filename`, with their branches. */
function schemasAt(tool: string, path: string): JsonSchema[] {
  if (!(SHARED_TOOL_NAMES as readonly string[]).includes(tool)) return [];
  const expand = (schema: JsonSchema): JsonSchema[] => [
    schema,
    ...(Array.isArray(schema.anyOf) ? (schema.anyOf as unknown[]).filter(isSchema).flatMap(expand) : []),
  ];
  let candidates = expand(sharedTool(tool as SharedToolName).inputSchema as JsonSchema);
  for (const step of path.match(/\[\]|[^.[\]]+/g) ?? []) {
    candidates = candidates
      .map((schema) =>
        step === '[]' ? schema.items : isSchema(schema.properties) ? schema.properties[step] : undefined,
      )
      .filter(isSchema)
      .flatMap(expand);
  }
  return candidates;
}

describe('SHARED_ARGUMENT_HINTS', () => {
  const entries = Object.entries(SHARED_ARGUMENT_HINTS).flatMap(([tool, argumentsByName]) =>
    Object.entries(argumentsByName).flatMap(([argument, hints]) =>
      Object.keys(hints).map((reason) => ({ tool, argument, reason })),
    ),
  );

  it.each(entries)('$tool $argument $reason names a shared argument and reason', ({ tool, argument, reason }) => {
    expect(schemasAt(tool, argument)).not.toHaveLength(0);
    expect(INVALID_ARGUMENT_REASONS).toContain(reason);
  });
});

describe('argumentIssueMessage', () => {
  const message = (issue: ArgumentMessageIssue, tool = 'local_tool') => argumentIssueMessage(tool, issue);

  it("states a shared argument's advertised range and adds its hint on the matching side", () => {
    const pageSize = { path: ['pageSize'], origin: 'number', inclusive: true } as const;
    expect(message({ ...pageSize, code: 'too_big', maximum: 25, input: 100 }, 'get_thread')).toBe(
      'must be from 1 to 25. Pass nextPageToken as pageToken to read more',
    );
    expect(message({ ...pageSize, code: 'too_small', minimum: 1, input: 0 }, 'get_thread')).toBe(
      'must be from 1 to 25',
    );
  });

  it('words an alias like the tool it names', () => {
    const issue = { code: 'too_big', path: ['pageSize'], origin: 'number', maximum: 100, inclusive: true, input: 101 };
    expect(message(issue, 'search_emails')).toBe('must be from 1 to 100');
    expect(message(issue, 'search_emails')).toBe(message(issue, 'list_emails'));
  });

  it('reads the range from the schema a tool that is not shared advertises', () => {
    const schema = { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } } };
    const issue = { code: 'too_big', path: ['limit'], origin: 'number', maximum: 50, inclusive: true, input: 51 };
    expect(argumentIssueMessage('local_tool', issue, schema)).toBe('must be from 1 to 50');
    expect(argumentIssueMessage('local_tool', issue)).toBe('must be at most 50');
  });

  it('names only the enforced bound when a product limit differs from the advertised one', () => {
    expect(
      message(
        { code: 'too_big', path: ['pageSize'], origin: 'number', maximum: 20, inclusive: true, input: 21 },
        'get_thread',
      ),
    ).toBe('must be at most 20. Pass nextPageToken as pageToken to read more');
    expect(message({ code: 'too_big', path: ['n'], origin: 'number', maximum: 5, inclusive: false, input: 5 })).toBe(
      'must be less than 5',
    );
    expect(message({ code: 'too_small', path: ['n'], origin: 'number', minimum: 0, inclusive: true, input: -1 })).toBe(
      'must be at least 0',
    );
  });

  it('describes text and list sizes', () => {
    expect(message({ code: 'too_small', path: ['s'], origin: 'string', minimum: 1, inclusive: true, input: '' })).toBe(
      'must not be empty',
    );
    expect(
      message({ code: 'too_big', path: ['s'], origin: 'string', maximum: 3, inclusive: true, input: 'long' }),
    ).toBe('must be at most 3 characters');
    expect(message({ code: 'too_big', path: ['s'], origin: 'string', maximum: 1, exact: true, input: 'ab' })).toBe(
      'must be exactly 1 character',
    );
    expect(message({ code: 'too_small', path: ['a'], origin: 'array', minimum: 1, inclusive: true, input: [] })).toBe(
      'must not be empty',
    );
    expect(
      message({ code: 'too_big', path: ['a'], origin: 'array', maximum: 2, inclusive: true, input: [1, 2, 3] }),
    ).toBe('must have at most 2 items');
  });

  it('says what type an argument needs without repeating the value', () => {
    expect(message({ code: 'invalid_type', path: ['id'], expected: 'string', input: 42 })).toBe(
      'must be a string, not a number',
    );
    expect(message({ code: 'invalid_type', path: ['ids'], expected: 'array', input: 'secret' })).toBe(
      'must be an array, not a string',
    );
    expect(message({ code: 'invalid_type', path: ['n'], expected: 'int', input: 1.5 })).toBe('must be a whole number');
    expect(message({ code: 'invalid_type', path: ['id'], expected: 'string', input: undefined })).toBe('is required');
    expect(
      message({
        code: 'invalid_union',
        path: ['to'],
        input: 3,
        errors: [
          [{ code: 'invalid_type', expected: 'string', path: [] }],
          [{ code: 'invalid_type', expected: 'array', path: [] }],
        ],
      }),
    ).toBe('must be a string or an array, not a number');
  });

  it('lists allowed values and formats', () => {
    expect(message({ code: 'invalid_value', path: ['c'], values: ['bug', 'feature', 'other'], input: 'x' })).toBe(
      'must be one of "bug", "feature" or "other"',
    );
    expect(message({ code: 'invalid_value', path: ['c'], values: ['x'], input: 'y' })).toBe('must be "x"');
    expect(message({ code: 'invalid_value', path: ['c'], values: ['x'], input: undefined })).toBe('is required');
    expect(message({ code: 'invalid_format', path: ['e'], format: 'email', input: 'nope' })).toBe(
      'must be an email address',
    );
    expect(message({ code: 'invalid_format', path: ['p'], format: 'starts_with', prefix: 'a', input: 'b' })).toBe(
      'must start with "a"',
    );
    expect(message({ code: 'not_multiple_of', path: ['n'], divisor: 5, input: 3 })).toBe('must be a multiple of 5');
  });

  it("keeps the validator's message for issues it cannot explain", () => {
    expect(message({ code: 'custom', path: ['x'], input: 1 })).toBeUndefined();
    expect(message({ code: 'invalid_union', path: ['x'], input: 1, errors: [] })).toBeUndefined();
    expect(message({ code: 'invalid_type', path: ['x'], expected: 'symbol', input: 1 })).toBeUndefined();
    expect(message({ code: 'too_big', path: ['d'], origin: 'date', maximum: 1, input: 2 })).toBeUndefined();
  });

  it('adds a hint only to its own tool, argument and reason', () => {
    expect(message({ code: 'invalid_type', path: ['pageSize'], expected: 'number', input: 'ten' }, 'get_thread')).toBe(
      'must be a number, not a string',
    );
    expect(
      message(
        { code: 'too_big', path: ['pageSize'], origin: 'number', maximum: 25, inclusive: true, input: 100 },
        'list_emails',
      ),
    ).not.toContain('nextPageToken');
  });
});
