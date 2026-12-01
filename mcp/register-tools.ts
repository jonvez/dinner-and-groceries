/**
 * Hands the tools to the MCP SDK. Each call gets a fresh context (who the
 * assistant is acting as, checked every time) and runs one tool. The answer is
 * always one text item: the tool's data as JSON, or an error written for
 * people. A throw from anywhere becomes the generic `TOOL_FAILED`; only its
 * class, status and code go to stderr.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { describeError, logLine } from "./log";
import { READ_TOOLS } from "./tools/read-tools";
import type { ToolContext, ToolDef, ToolResult } from "./tools/types";
import { WRITE_TOOLS } from "./tools/write-tools";

export const TOOL_FAILED = "Something went wrong talking to the app. Try again.";

type GetContext = () => Promise<ToolResult<ToolContext>>;

function text(body: string) {
  return { content: [{ type: "text" as const, text: body }] };
}

function error(body: string) {
  return { isError: true, ...text(body) };
}

async function answer(tool: ToolDef, getContext: GetContext, input: unknown) {
  try {
    const context = await getContext();
    if (!context.ok) return error(context.error);
    const result = await tool.handler(context.data, input as Parameters<ToolDef["handler"]>[1]);
    return result.ok ? text(JSON.stringify(result.data ?? null)) : error(result.error);
  } catch (thrown) {
    logLine(`Tool ${tool.name} failed: ${describeError(thrown)}`);
    return error(TOOL_FAILED);
  }
}

/**
 * Registers each tool. The SDK parses a call's arguments with the tool's
 * `inputSchema` before `answer` runs, so a handler only sees valid input.
 */
export function registerTools(
  server: Pick<McpServer, "registerTool">,
  tools: ToolDef[],
  getContext: GetContext,
): void {
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      (input: unknown) => answer(tool, getContext, input),
    );
  }
}

/** The server with every tool registered; the caller connects a transport. */
export function createMcpServer(getContext: GetContext): McpServer {
  const server = new McpServer({ name: "dinner-and-groceries", version: "0.1.0" });
  registerTools(server, [...READ_TOOLS, ...WRITE_TOOLS], getContext);
  return server;
}
