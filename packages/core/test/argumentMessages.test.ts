import { describe, expect, it } from 'vitest';
import {
  INVALID_ARGUMENT_REASONS,
  SHARED_ARGUMENT_MESSAGES,
  SHARED_TOOL_NAMES,
  sharedTool,
  type SharedToolName,
} from '../src/mcp/index.js';

type JsonSchema = Record<string, unknown>;

/** The argument's schema without the null branch that optional arguments advertise. */
function argumentSchema(tool: string, argument: string): JsonSchema | undefined {
  if (!(SHARED_TOOL_NAMES as readonly string[]).includes(tool)) return undefined;
  const properties = sharedTool(tool as SharedToolName).inputSchema.properties as
    | Record<string, JsonSchema>
    | undefined;
  const schema = properties?.[argument];
  const branches = Array.isArray(schema?.anyOf) ? (schema.anyOf as JsonSchema[]) : schema ? [schema] : [];
  return branches.find((branch) => branch.type !== 'null');
}

describe('SHARED_ARGUMENT_MESSAGES', () => {
  const entries = Object.entries(SHARED_ARGUMENT_MESSAGES).flatMap(([tool, argumentsByName]) =>
    Object.entries(argumentsByName).flatMap(([argument, messages]) =>
      Object.entries(messages).map(([reason, message]) => ({ tool, argument, reason, message })),
    ),
  );

  it.each(entries)('$tool $argument $reason names a shared argument and reason', ({ tool, argument, reason }) => {
    expect(argumentSchema(tool, argument)).toBeDefined();
    expect(INVALID_ARGUMENT_REASONS).toContain(reason);
  });

  it.each(entries)('$tool $argument $reason states the bounds the schema advertises', ({ tool, argument, message }) => {
    const schema = argumentSchema(tool, argument)!;
    for (const bound of ['minimum', 'maximum'] as const) {
      if (typeof schema[bound] === 'number') expect(message).toMatch(new RegExp(`\\b${schema[bound]}\\b`));
    }
  });

  it('tells an agent how to page get_thread only when pageSize is too big', () => {
    expect(SHARED_ARGUMENT_MESSAGES.get_thread.pageSize).toEqual({
      too_small: 'must be from 1 to 25',
      too_big: 'must be from 1 to 25. Pass nextPageToken as pageToken to read more',
    });
  });
});
