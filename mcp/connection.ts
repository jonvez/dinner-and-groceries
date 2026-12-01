/**
 * The server's one assistant client, and the context each tool call gets.
 *
 * The client is created ONCE, at startup: each client starts its own refresh
 * timer and may sign in afresh. Every tool call then builds its context from
 * that client, so membership is checked per call.
 *
 * If startup fails, the server still runs and every tool answers why:
 * - no setup, a refused sign-in, or any Keychain failure: run setup (never
 *   retried; setup is a person's job, and a retry could repeat a refused sign-in);
 * - an outage: the outage message, retried at most once per later tool call.
 */
import { ServiceUnavailableError, SetupRequiredError, createAssistantClient } from "./client";
import type { DbClient } from "./client";
import type { McpConfig } from "./config";
import { describeError, logLine } from "./log";
import { TOOL_FAILED } from "./register-tools";
import { KeychainError } from "./secret-store";
import type { SecretStore } from "./secret-store";
import { buildContext, fail } from "./tools/context";
import type { ToolContext, ToolResult } from "./tools/types";

export const SETUP_FIRST = "Run the setup command first: see docs/runbooks/mcp-companion.md";

export const STORAGE_FAILURE_LOG =
  "Couldn't save the assistant's session to the Keychain; carrying on with the one in memory.";

type Failure = { message: string; retry: boolean };

type Settled = { kind: "ready"; client: DbClient } | { kind: "failed"; failure: Failure };

type State = { kind: "connecting"; attempt: Promise<Settled> } | Settled;

function failureOf(error: unknown): Failure {
  // Both of SetupRequiredError's messages say to run setup, and carry no value.
  if (error instanceof SetupRequiredError) return { message: error.message, retry: false };
  // A missing item, a locked Keychain and a `security` failure all read alike.
  if (error instanceof KeychainError) return { message: SETUP_FIRST, retry: false };
  if (error instanceof ServiceUnavailableError) return { message: error.message, retry: true };
  return { message: TOOL_FAILED, retry: true };
}

export type Connection = { getContext(): Promise<ToolResult<ToolContext>> };

export function createConnection(
  connect: () => Promise<DbClient>,
  appUrl: string,
  context: typeof buildContext = buildContext,
): Connection {
  let state: State;
  // Read through a function: TypeScript would otherwise keep a narrowing of
  // `state` across the awaits below, where another call may have changed it.
  const current = (): State => state;

  function start() {
    // Run now, not on a later tick, and turn a synchronous throw into a failure.
    const attempt = new Promise<DbClient>((resolve) => resolve(connect())).then(
      (client): Settled => (state = { kind: "ready", client }),
      (error: unknown): Settled => {
        logLine(`Couldn't start the assistant's session: ${describeError(error)}`);
        return (state = { kind: "failed", failure: failureOf(error) });
      },
    );
    state = { kind: "connecting", attempt };
  }

  start();

  return {
    async getContext() {
      const before = current();
      // A failure that was settled before this call: one fresh try, shared with
      // any call made meanwhile.
      if (before.kind === "failed" && before.failure.retry) start();
      const now = current();
      // The outcome of the attempt awaited, whatever a later call has started since.
      const settled = now.kind === "connecting" ? await now.attempt : now;
      if (settled.kind === "ready") return context(settled.client, appUrl);
      return fail(settled.failure.message);
    },
  };
}

/** Connects as the assistant; a Keychain failure after startup is logged. */
export function assistantConnector(
  config: McpConfig,
  store: SecretStore,
  create: typeof createAssistantClient = createAssistantClient,
): () => Promise<DbClient> {
  return () =>
    create(config, store, { onStorageFailure: () => logLine(STORAGE_FAILURE_LOG) });
}
