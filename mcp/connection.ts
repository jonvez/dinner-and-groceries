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
 *
 * If a running client's session is dropped (its refresh token was revoked, say:
 * every server process shares the one stored session), the call that finds it
 * gone stops that client and connects afresh, which signs in with the stored
 * password, then tries once more. Calls that find it gone meanwhile share that
 * one sign-in. A refused sign-in then sticks, like a refused one at startup, so
 * the password is never tried again until a restart.
 */
import { ServiceUnavailableError, SetupRequiredError, createAssistantClient } from "./client";
import type { DbClient } from "./client";
import type { McpConfig } from "./config";
import { describeError, logLine } from "./log";
import { TOOL_FAILED } from "./register-tools";
import { KeychainError } from "./secret-store";
import type { SecretStore } from "./secret-store";
import { NOT_SIGNED_IN, buildContext, fail } from "./tools/context";
import type { ToolContext, ToolResult } from "./tools/types";

export const SETUP_FIRST = "Run the setup command first: see docs/runbooks/mcp-companion.md";

/** Told of a failed Keychain read or save, after startup. */
export const STORAGE_FAILURE_LOG =
  "Couldn't use the Keychain for the assistant's session; carrying on with the one in memory.";

export const SIGNING_IN_AGAIN_LOG =
  "The assistant's session was dropped; signing in again with the stored password.";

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

  /** Connects afresh; `replacing`'s refresh timer is stopped first. */
  function start(replacing?: DbClient) {
    // At startup, connect now, not on a later tick. Either way the state is
    // `connecting` before this returns, so a concurrent call shares the attempt,
    // and a synchronous throw becomes a failure.
    const connected = replacing
      ? Promise.resolve()
          .then(() => replacing.auth.stopAutoRefresh())
          .catch(() => {})
          .then(connect)
      : new Promise<DbClient>((resolve) => resolve(connect()));
    const attempt = connected.then(
      (client): Settled => (state = { kind: "ready", client }),
      (error: unknown): Settled => {
        logLine(`Couldn't start the assistant's session: ${describeError(error)}`);
        return (state = { kind: "failed", failure: failureOf(error) });
      },
    );
    state = { kind: "connecting", attempt };
  }

  /** The outcome of the attempt in flight, or the settled state. */
  function settled(): Promise<Settled> | Settled {
    const now = current();
    return now.kind === "connecting" ? now.attempt : now;
  }

  /**
   * Replaces `lost`, whose session is gone. Only the first call to find it gone
   * starts the sign-in; others share it, or find its outcome already settled.
   */
  function reconnect(lost: DbClient): Promise<Settled> | Settled {
    const now = current();
    if (now.kind === "ready" && now.client === lost) {
      logLine(SIGNING_IN_AGAIN_LOG);
      start(lost);
    }
    return settled();
  }

  start();

  return {
    async getContext() {
      const before = current();
      // A failure that was settled before this call: one fresh try, shared with
      // any call made meanwhile.
      if (before.kind === "failed" && before.failure.retry) start();
      // The outcome of the attempt awaited, whatever a later call has started since.
      const ready = await settled();
      if (ready.kind !== "ready") return fail(ready.failure.message);
      const result = await context(ready.client, appUrl);
      if (result.ok || result.error !== NOT_SIGNED_IN) return result;

      // The session was dropped while this client ran: sign in again, once.
      const again = await reconnect(ready.client);
      if (again.kind !== "ready") return fail(again.failure.message);
      return context(again.client, appUrl);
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
