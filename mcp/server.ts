/**
 * The Dinner & Groceries MCP server, over stdio:
 *   node --import <repo>/mcp/register.mjs <repo>/mcp/server.ts
 * with DG_SUPABASE_URL, DG_SUPABASE_ANON_KEY, DG_APP_URL and, optionally,
 * DG_KEYCHAIN_SERVICE (see docs/runbooks/mcp-companion.md).
 *
 * stdout is the protocol: every log line goes to stderr (`log.ts`). The server
 * starts even when the assistant can't sign in, so the reason reaches the user
 * as each tool's answer (`connection.ts`).
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { readConfig } from "./config";
import type { McpConfig } from "./config";
import { assistantConnector, createConnection } from "./connection";
import { describeError, logLine } from "./log";
import { createMcpServer } from "./register-tools";
import { KeychainStore } from "./secret-store";

/** Where the server will look for Supabase: an origin, never a path or credentials. */
function originOf(url: string) {
  try {
    return new URL(url).origin;
  } catch {
    return "(DG_SUPABASE_URL is not a valid URL)";
  }
}

async function main() {
  let config: McpConfig;
  try {
    config = readConfig();
  } catch (error) {
    // readConfig's messages name variables, never values.
    logLine(error instanceof Error ? error.message : "Couldn't read the configuration");
    process.exitCode = 1;
    return;
  }

  logLine(
    `Starting: Supabase at ${originOf(config.supabaseUrl)}, Keychain service "${config.keychainService}"`,
  );
  const store = new KeychainStore(config.keychainService);
  const connection = createConnection(assistantConnector(config, store), config.appUrl);
  const server = createMcpServer(() => connection.getContext());
  await server.connect(new StdioServerTransport());
}

main().catch((error: unknown) => {
  logLine(`Stopped: ${describeError(error)}`);
  process.exitCode = 1;
});
