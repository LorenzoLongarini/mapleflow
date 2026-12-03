import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";
import type { EditorSession } from "../app/editorSession.js";
import { expandIds, IdIndex, shortenIds } from "./ids.js";

export type ToolArgs = Record<string, unknown>;
export type ToolSchema = Record<string, z.ZodType>;
export type ToolHandler = (args: ToolArgs) => unknown | Promise<unknown>;

export interface ImageBlock {
  type: "image";
  data: string;
  mimeType: string;
}

type ToolContent = { type: "text"; text: string } | ImageBlock;

interface ToolResponse {
  [key: string]: unknown;
  content: ToolContent[];
  isError?: boolean;
}

interface ToolDefinition {
  description: string;
  schema: z.ZodObject;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  handler: ToolHandler;
}

/**
 * A result that carries pictures. MCP delivers images as their own content
 * blocks: base64 left inside the JSON is just characters no model can see.
 */
export class ToolOutput {
  constructor(
    readonly value: unknown,
    readonly images: ImageBlock[] = []
  ) {}
}

/**
 * Holds the MapleFlow tools and the conventions they share: short IDs in and
 * out, compact JSON, and failures reported as tool errors the model can read
 * instead of protocol errors that end the call.
 *
 * Tools are served through the low-level protocol handlers rather than the
 * SDK's registry so the advertised schemas stay lean: every client pays for
 * the tool list on each session, before it has made a single edit.
 */
export class Toolkit {
  private readonly tools = new Map<string, ToolDefinition>();

  constructor(readonly session: EditorSession) {}

  /** A tool that only reads. Clients may run these without asking the user. */
  read(name: string, description: string, inputSchema: ToolSchema, handler: ToolHandler): void {
    this.define(name, description, inputSchema, handler, true);
  }

  /** A tool that changes the project or writes files. */
  edit(name: string, description: string, inputSchema: ToolSchema, handler: ToolHandler): void {
    this.define(name, description, inputSchema, handler, false);
  }

  /** Serves `tools/list` and `tools/call` on a server that is not connected yet. */
  attach(server: Server): void {
    server.registerCapabilities({ tools: {} });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [...this.tools].map(([name, tool]) => ({
        name,
        description: tool.description,
        inputSchema: tool.inputSchema as { type: "object" },
        ...(tool.readOnly ? { annotations: { readOnlyHint: true } } : {})
      }))
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) =>
      this.call(request.params.name, request.params.arguments ?? {})
    );
  }

  private define(
    name: string,
    description: string,
    inputSchema: ToolSchema,
    handler: ToolHandler,
    readOnly: boolean
  ): void {
    const schema = z.object(inputSchema);
    this.tools.set(name, { description, schema, inputSchema: leanJsonSchema(schema), readOnly, handler });
  }

  private async call(name: string, rawArgs: ToolArgs): Promise<ToolResponse> {
    const tool = this.tools.get(name);
    if (!tool) return failure(`Unknown tool: ${name}`);
    const parsed = tool.schema.safeParse(rawArgs);
    if (!parsed.success) return failure(`Invalid arguments for ${name}: ${describeIssues(parsed.error)}`);

    try {
      const output = await tool.handler(expandIds(parsed.data as ToolArgs, this.projectIds()));
      const value = output instanceof ToolOutput ? output.value : output;
      const images = output instanceof ToolOutput ? output.images : [];
      // Read the IDs again: the tool may just have created the ones it returns.
      const text = JSON.stringify(shortenIds(value, this.projectIds()));
      return { content: [{ type: "text", text }, ...images] };
    } catch (error) {
      return failure(error instanceof Error ? error.message : "Tool failed");
    }
  }

  private projectIds(): IdIndex {
    return new IdIndex(this.session.projectIds());
  }
}

function failure(message: string): ToolResponse {
  return { content: [{ type: "text", text: message }], isError: true };
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
    .join("; ");
}

/**
 * JSON Schema for a tool's arguments without what a model does not need: the
 * `$schema` URI, and the safe-integer bounds zod attaches to every integer.
 */
function leanJsonSchema(schema: z.ZodObject): Record<string, unknown> {
  const { $schema: _dialect, ...jsonSchema } = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  return prune(jsonSchema) as Record<string, unknown>;
}

function prune(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(prune);
  if (typeof node !== "object" || node === null) return node;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "maximum" && value === Number.MAX_SAFE_INTEGER) continue;
    if (key === "minimum" && value === Number.MIN_SAFE_INTEGER) continue;
    result[key] = prune(value);
  }
  return result;
}
