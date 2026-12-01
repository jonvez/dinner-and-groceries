// @vitest-environment node
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { TOOL_FAILED, createMcpServer, registerTools } from "./register-tools";
import type { ToolContext, ToolDef, ToolResult } from "./tools/types";

type Callback = (args: Record<string, unknown>) => Promise<{
  content: { type: string; text: string }[];
  isError?: boolean;
}>;
type Registration = { name: string; config: Record<string, unknown>; cb: Callback };

/** Records what `registerTools` registers, as `McpServer` would receive it. */
function fakeServer() {
  const registrations: Registration[] = [];
  return {
    registrations,
    registerTool(name: string, config: unknown, cb: unknown) {
      registrations.push({
        name,
        config: config as Record<string, unknown>,
        cb: cb as Callback,
      });
      return {} as never;
    },
  };
}

const CONTEXT: ToolContext = {
  supabase: {} as ToolContext["supabase"],
  actor: { householdId: "h1", memberId: "m1", weekStartDay: 1 },
  appUrl: "http://app.test",
};

const okContext = async (): Promise<ToolResult<ToolContext>> => ({ ok: true, data: CONTEXT });

function echoTool(handler: ToolDef["handler"]): ToolDef {
  return {
    name: "echo",
    description: "Echoes.",
    inputSchema: { text: z.string().optional() },
    handler,
  };
}

/** Registers one tool and returns its SDK callback. */
function register(
  tool: ToolDef,
  getContext: () => Promise<ToolResult<ToolContext>> = okContext,
) {
  const server = fakeServer();
  registerTools(server, [tool], getContext);
  return server.registrations[0].cb;
}

/** A raw error of the kind a library throws, with a body worth hiding. */
function rawError() {
  return Object.assign(
    new TypeError("fetch failed: relation private.secrets password=hunter2"),
    { status: 503, code: "ECONNREFUSED" },
  );
}

let stderr: ReturnType<typeof vi.spyOn>;
let stdout: ReturnType<typeof vi.spyOn>;

function stderrText() {
  return stderr.mock.calls.map((call: unknown[]) => String(call[0])).join("");
}

beforeEach(() => {
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  stdout = vi.spyOn(process.stdout, "write");
});

afterEach(() => {
  // stdout is the MCP protocol: nothing here may ever write to it.
  expect(stdout).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

describe("registerTools", () => {
  it("registers every tool with its name, description and input schema", () => {
    const server = fakeServer();
    const first = echoTool(async () => ({ ok: true, data: 1 }));
    const second = { ...first, name: "other", description: "Other." };

    registerTools(server, [first, second], okContext);

    expect(server.registrations.map((r) => r.name)).toEqual(["echo", "other"]);
    expect(server.registrations[0].config).toMatchObject({
      description: "Echoes.",
      inputSchema: first.inputSchema,
    });
  });

  it("answers an ok result with its data as JSON text", async () => {
    const handler = vi.fn(async () => ({ ok: true as const, data: { id: "d1", n: 2 } }));
    const cb = register(echoTool(handler));

    const result = await cb({ text: "hi" });

    expect(result).toEqual({
      content: [{ type: "text", text: JSON.stringify({ id: "d1", n: 2 }) }],
    });
    expect(handler).toHaveBeenCalledWith(CONTEXT, { text: "hi" });
  });

  it("answers an error result as an error, with that result's text", async () => {
    const cb = register(
      echoTool(async () => ({ ok: false, error: "No recipe with that id in this household." })),
    );

    expect(await cb({})).toEqual({
      isError: true,
      content: [{ type: "text", text: "No recipe with that id in this household." }],
    });
  });

  it("answers the context's error without running the tool", async () => {
    const handler = vi.fn(async () => ({ ok: true as const, data: 1 }));
    const cb = register(echoTool(handler), async () => ({
      ok: false,
      error: "Run the setup command first: see docs/runbooks/mcp-companion.md",
    }));

    expect(await cb({})).toEqual({
      isError: true,
      content: [
        { type: "text", text: "Run the setup command first: see docs/runbooks/mcp-companion.md" },
      ],
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("answers a throwing tool with the generic message, never the thrown one", async () => {
    const cb = register(
      echoTool(async () => {
        throw rawError();
      }),
    );

    const result = await cb({});

    expect(result).toEqual({ isError: true, content: [{ type: "text", text: TOOL_FAILED }] });
    expect(JSON.stringify(result)).not.toContain("hunter2");
    expect(JSON.stringify(result)).not.toContain("fetch failed");
  });

  it("has the generic copy the brief asks for", () => {
    expect(TOOL_FAILED).toBe("Something went wrong talking to the app. Try again.");
  });

  it("answers a throwing context the same way", async () => {
    const cb = register(
      echoTool(async () => ({ ok: true, data: 1 })),
      async () => {
        throw rawError();
      },
    );

    expect(await cb({})).toEqual({
      isError: true,
      content: [{ type: "text", text: TOOL_FAILED }],
    });
  });

  it("logs a throw to stderr as its class, status, code and tool, and nothing else", async () => {
    const cb = register(
      echoTool(async () => {
        throw rawError();
      }),
    );

    await cb({ text: "sk-live-SECRET-ARGUMENT" });

    const logged = stderrText();
    expect(logged).toContain("echo");
    expect(logged).toContain("TypeError");
    expect(logged).toContain("503");
    expect(logged).toContain("ECONNREFUSED");
    expect(logged).not.toContain("hunter2");
    expect(logged).not.toContain("fetch failed");
    expect(logged).not.toContain("sk-live-SECRET-ARGUMENT");
    expect(logged.endsWith("\n")).toBe(true);
  });

  it("never logs a code that could be a value", async () => {
    const cb = register(
      echoTool(async () => {
        throw Object.assign(new Error("x"), { code: "token=eyJhbGciOi secret", status: "n/a" });
      }),
    );

    await cb({});

    const logged = stderrText();
    expect(logged).toContain("Error");
    expect(logged).not.toContain("eyJhbGciOi");
    expect(logged).not.toContain("n/a");
  });

  it("logs a thrown non-error by its type only", async () => {
    const cb = register(
      echoTool(async () => {
        throw "refresh_token=abc123";
      }),
    );

    const result = await cb({});

    expect(result.content[0].text).toBe(TOOL_FAILED);
    expect(stderrText()).toContain("string");
    expect(stderrText()).not.toContain("abc123");
  });

  it("logs nothing for a result that was not a throw", async () => {
    const cb = register(echoTool(async () => ({ ok: false, error: "Nope." })));

    await cb({ text: "sk-live-SECRET-ARGUMENT" });

    expect(stderr).not.toHaveBeenCalled();
  });
});

describe("createMcpServer, over the real SDK", () => {
  async function connect(getContext: () => Promise<ToolResult<ToolContext>>) {
    const server = createMcpServer(getContext);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await server.connect(serverSide);
    await client.connect(clientSide);
    return { client, server };
  }

  it("names itself and lists exactly the seven tools", async () => {
    const { client, server } = await connect(okContext);

    const { tools } = await client.listTools();

    expect(client.getServerVersion()).toMatchObject({
      name: "dinner-and-groceries",
      version: "0.1.0",
    });
    expect(tools.map((t) => t.name)).toEqual([
      "list_recipes",
      "get_recipe",
      "get_week",
      "get_grocery_list",
      "save_recipe",
      "propose_dish",
      "add_grocery_item",
    ]);
    const getRecipe = tools.find((t) => t.name === "get_recipe")!;
    expect(getRecipe.inputSchema.required).toEqual(["id"]);
    await client.close();
    await server.close();
  });

  it("returns a tool's error text to the client", async () => {
    const setupFirst = "Run the setup command first: see docs/runbooks/mcp-companion.md";
    const { client, server } = await connect(async () => ({ ok: false, error: setupFirst }));

    const result = await client.callTool({ name: "get_grocery_list", arguments: {} });

    expect(result).toMatchObject({ isError: true, content: [{ type: "text", text: setupFirst }] });
    await client.close();
    await server.close();
  });

  it("validates input before asking for a context", async () => {
    const getContext = vi.fn(okContext);
    const { client, server } = await connect(getContext);

    const result = await client.callTool({ name: "get_recipe", arguments: { id: "nope" } });

    expect(result.isError).toBe(true);
    expect(getContext).not.toHaveBeenCalled();
    await client.close();
    await server.close();
  });
});
