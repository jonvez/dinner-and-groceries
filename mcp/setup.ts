/**
 * The setup command, run once in a terminal:
 *   node --import <repo>/mcp/register.mjs <repo>/mcp/setup.ts
 * with the server's environment (see docs/runbooks/mcp-companion.md).
 *
 * It keeps the assistant's sign-in in the macOS Keychain and asks to join the
 * household the invite link is for. The password prompt doesn't echo.
 */
import { createAssistantClient } from "./client";
import { readConfig } from "./config";
import type { McpConfig } from "./config";
import { createPrompter } from "./prompt";
import { KeychainStore } from "./secret-store";
import { REQUEST_FAILED, runSetup } from "./setup-flow";

async function main() {
  // A failure until runSetup says otherwise: if the process ends any other way
  // (an input that closes, a promise that never settles), it must not exit 0.
  process.exitCode = 1;
  let config: McpConfig;
  try {
    config = readConfig();
  } catch (error) {
    // readConfig's messages name variables, never values.
    process.stderr.write(
      `${error instanceof Error ? error.message : "Couldn't read the configuration"}\n`,
    );
    return 1;
  }

  const store = new KeychainStore(config.keychainService);
  const prompter = createPrompter({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
    onInterrupt: () => process.exit(130),
  });
  try {
    return await runSetup(
      {
        ask: (question) => prompter.ask(question),
        askSecret: (question) => prompter.askSecret(question),
        say: (line) => process.stdout.write(`${line}\n`),
        warn: (line) => process.stderr.write(`${line}\n`),
      },
      { store, connect: () => createAssistantClient(config, store) },
    );
  } finally {
    prompter.close();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    // Nothing raw: an error here could quote what was typed.
    process.stderr.write(`${REQUEST_FAILED}\n`);
    process.exitCode = 1;
  },
);
