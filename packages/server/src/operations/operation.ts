import { sharedTool, type SharedToolName } from '@fluxmail/core/mcp';
import type { z } from 'zod';
import type { McpCapability } from '../permissions.js';
import type { EmailService } from '../service/emailService.js';

/** A JSON object a CLI command sends: a REST request body, or the arguments of a tool call. */
export type JsonObject = Record<string, unknown>;

/**
 * One mail operation and the form it takes on each interface: an MCP tool, a REST route and a CLI command.
 *
 * What the operation does is written once, in `run`. Its permission comes from the shared tool contract, so the
 * tool and the route can't ask for different ones. Each interface keeps its own names, schemas and wording,
 * because those differ on purpose: a route names a folder in its path and a tool in its arguments.
 *
 * The MCP server, the REST API and the CLI each register these with a small adapter, which wraps `run` in that
 * interface's own permission check, quota check, error mapping and telemetry.
 */
export interface MailOperation<Input extends { accountId?: string }, Output = unknown> {
  /**
   * Does the work and shapes the result both interfaces return. The service is the caller's own: REST makes one
   * for each request's credentials, so an operation never keeps one.
   */
  run(service: EmailService, input: Input): Promise<Output>;
  mcp: {
    /** The tool's name, which is also its telemetry operation and its entry in the shared contract. */
    tool: SharedToolName;
    inputSchema: z.ZodRawShape;
    /** Reads the input from a call's arguments. Left out when the arguments are the input. */
    // oxlint-disable-next-line typescript/no-explicit-any -- The MCP SDK validates the arguments against inputSchema.
    input?(args: any): Input;
    /** The arguments the CLI sends to Fluxmail Cloud for this input. Left out when the input is the arguments. */
    arguments?(input: Input): JsonObject;
  };
  rest: {
    method: 'get' | 'post' | 'patch' | 'delete';
    path: string;
    /** The route's OpenAPI operation ID, which is also its telemetry operation. */
    operationId: string;
    summary: string;
    description: string;
    params: z.ZodObject;
    body?: z.ZodObject;
    response: { schema: z.ZodType; description: string };
    /** Reads the input from a request that passed `params` and `body`. */
    // oxlint-disable-next-line typescript/no-explicit-any -- The route validates both against params and body.
    input(request: { params: any; body: any }): Input;
    /** The path parameters and body the CLI sends for this input. Throws for a value a URL can't carry. */
    request(input: Input): { params: Record<string, string>; body?: JsonObject };
  };
  cli: {
    /** The command's group and name, such as `folders delete`. Together they are its telemetry operation. */
    command: readonly [group: string, name: string];
    description: string;
    arguments?: ReadonlyArray<readonly [syntax: string, description: string]>;
    options?: ReadonlyArray<readonly [flags: string, description: string]>;
    /** Reads the input from the command line, without the account. Throws for values the command refuses. */
    input(args: Array<string | undefined>, options: Record<string, unknown>): Omit<Input, 'accountId'>;
  };
}

/** Keeps an operation's input type while a list holds operations of different inputs. */
export function defineOperation<Input extends { accountId?: string }, Output>(
  operation: MailOperation<Input, Output>,
): MailOperation<Input, Output> {
  return operation;
}

/** A list of operations whose inputs differ. */
// oxlint-disable-next-line typescript/no-explicit-any -- An adapter passes each operation only what its own readers return.
export type MailOperations = ReadonlyArray<MailOperation<any>>;

/** The permissions the shared tool contract gives a tool. */
export function sharedToolScopes(name: SharedToolName): McpCapability[] {
  const tool = sharedTool(name);
  return [...(tool.scope ? [tool.scope] : []), ...(tool.alsoRequires ? [tool.alsoRequires] : [])];
}

/**
 * The permissions the shared tool contract gives an operation, on every interface. A REST route with no
 * permissions is open to any API key, so an operation whose tool has none is refused.
 */
export function operationScopes(operation: { mcp: { tool: SharedToolName } }): McpCapability[] {
  const scopes = sharedToolScopes(operation.mcp.tool);
  if (!scopes.length) throw new Error(`The shared tool ${operation.mcp.tool} has no permission for an operation.`);
  return scopes;
}

/** The path of a request, with each parameter of the route's template filled in and escaped. */
export function operationPath(template: string, params: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const value = params[name];
    if (value === undefined) throw new Error(`The route ${template} needs the path parameter ${name}.`);
    return encodeURIComponent(value);
  });
}
