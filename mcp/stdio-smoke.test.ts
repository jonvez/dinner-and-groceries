// @vitest-environment node
/**
 * The real stdio entry point, as a client launches it:
 *   node --import ./mcp/register.mjs mcp/server.ts
 *
 * stdout is the protocol, so EVERY line on it must be JSON-RPC; a stray
 * `console.log` anywhere in the server or a core it imports would break every
 * client. This drives a real handshake and a tool listing, and checks each line.
 *
 * It needs no stack and no network: the config is dummy, and the server has no
 * sign-in. On macOS the Keychain service is unique to the run, so the server only
 * looks up items that don't exist and writes nothing. On Linux (CI) there is no
 * `/usr/bin/security`, which the server answers with "run setup first". Either
 * way it starts, and every tool says to run setup.
 *
 * DG_SMOKE_KEYCHAIN_SERVICE names the service instead, so a person can check
 * afterwards that no item was made (`security find-generic-password -s <name>`
 * exits 44).
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { SETUP_FIRST } from "./connection";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const TOOLS = [
  "add_grocery_item",
  "get_grocery_list",
  "get_recipe",
  "get_week",
  "list_recipes",
  "propose_dish",
  "save_recipe",
];

type Message = { jsonrpc?: unknown; id?: unknown; result?: Record<string, unknown> };

/** Runs the server, sends `requests` one per line, and collects what it prints. */
async function converse(requests: object[], lastId: number) {
  const child = spawn(process.execPath, ["--import", "./mcp/register.mjs", "mcp/server.ts"], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DG_SUPABASE_URL: "http://127.0.0.1:9",
      DG_SUPABASE_ANON_KEY: "dummy-anon-key",
      DG_APP_URL: "http://127.0.0.1:9",
      DG_KEYCHAIN_SERVICE:
        process.env.DG_SMOKE_KEYCHAIN_SERVICE || `dg-stdio-smoke-${randomUUID()}`,
    },
  });
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  const exited = new Promise<void>((resolve) => child.on("close", () => resolve()));

  const answered = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", () => reject(new Error(`server exited early; stderr:\n${stderr}`)));
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const done = stdout
        .split("\n")
        .filter((line) => line.trim() !== "")
        .some((line) => {
          try {
            return (JSON.parse(line) as Message).id === lastId;
          } catch {
            return false;
          }
        });
      if (done) resolve();
    });
  });

  for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
  try {
    await answered;
  } finally {
    child.stdin.end();
    child.kill();
    await exited;
  }
  return { stdout, stderr };
}

describe("the stdio server", () => {
  it("speaks only JSON-RPC on stdout, and lists its seven tools", async () => {
    const { stdout, stderr } = await converse(
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "stdio-smoke", version: "0.0.0" },
          },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "get_week", arguments: {} },
        },
      ],
      3,
    );

    const lines = stdout.split("\n").filter((line) => line !== "");
    expect(lines.length).toBeGreaterThanOrEqual(3);
    const messages = lines.map((line) => {
      let message: Message;
      try {
        message = JSON.parse(line) as Message;
      } catch {
        throw new Error(`stdout line is not JSON: ${line}`);
      }
      expect(message.jsonrpc).toBe("2.0");
      return message;
    });

    const byId = new Map(messages.map((message) => [message.id, message]));
    expect(byId.get(1)?.result).toHaveProperty("serverInfo");
    const tools = byId.get(2)?.result?.tools as { name: string }[];
    expect(tools.map((tool) => tool.name).sort()).toEqual(TOOLS);
    // Without a sign-in, a tool answers why, and the server keeps running.
    expect(byId.get(3)?.result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: SETUP_FIRST }],
    });
    // The log went to stderr.
    expect(stderr).toContain("[dinner-and-groceries-mcp] Starting:");
  }, 30_000);
});
