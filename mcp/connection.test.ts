// @vitest-environment node
import { AuthRetryableFetchError } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ServiceUnavailableError, SetupRequiredError } from "./client";
import type { AssistantClientOptions, DbClient } from "./client";
import type { McpConfig } from "./config";
import {
  SETUP_FIRST,
  SIGNING_IN_AGAIN_LOG,
  STORAGE_FAILURE_LOG,
  assistantConnector,
  createConnection,
} from "./connection";
import { TOOL_FAILED } from "./register-tools";
import { KeychainError, MemoryStore } from "./secret-store";
import { NOT_SIGNED_IN } from "./tools/context";
import type { ToolContext, ToolResult } from "./tools/types";

const APP_URL = "http://app.test";
const CLIENT = { id: "the-one-client" } as unknown as DbClient;

/** Stands in for `buildContext`: records each client and URL it is given. */
function contextSpy() {
  return vi.fn(
    async (supabase: DbClient, appUrl: string): Promise<ToolResult<ToolContext>> => ({
      ok: true,
      data: { supabase, appUrl } as unknown as ToolContext,
    }),
  );
}

/** A connect function that answers from `outcomes` in turn (the last repeats). */
function connectWith(...outcomes: (DbClient | Error)[]) {
  let call = 0;
  return vi.fn(async () => {
    const outcome = outcomes[Math.min(call++, outcomes.length - 1)];
    if (outcome instanceof Error) throw outcome;
    return outcome;
  });
}

const unavailable = () =>
  new ServiceUnavailableError("Can't reach Dinner & Groceries right now; try again shortly");

let stderr: ReturnType<typeof vi.spyOn>;
const stderrText = () => stderr.mock.calls.map((call: unknown[]) => String(call[0])).join("");

beforeEach(() => {
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createConnection", () => {
  it("creates the client once, at startup, before any tool call", async () => {
    const connect = connectWith(CLIENT);
    createConnection(connect, APP_URL, contextSpy());

    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("builds a context per call from that one client", async () => {
    const connect = connectWith(CLIENT);
    const context = contextSpy();
    const connection = createConnection(connect, APP_URL, context);

    await connection.getContext();
    await connection.getContext();
    await Promise.all([connection.getContext(), connection.getContext()]);

    expect(connect).toHaveBeenCalledTimes(1);
    expect(context).toHaveBeenCalledTimes(4);
    for (const call of context.mock.calls) {
      expect(call[0]).toBe(CLIENT);
      expect(call[1]).toBe(APP_URL);
    }
  });

  it("passes on a context failure as it is", async () => {
    const context = vi.fn(async () => ({ ok: false as const, error: "Not a member." }));
    const connection = createConnection(connectWith(CLIENT), APP_URL, context);

    expect(await connection.getContext()).toEqual({ ok: false, error: "Not a member." });
  });

  describe("when a running server's session is dropped", () => {
    const REFUSED = "The assistant's sign-in was refused; run setup again";

    /** A client whose auto-refresh can be stopped, and whether it was. */
    function droppableClient(id: string) {
      const stopAutoRefresh = vi.fn(async () => {});
      return { client: { id, auth: { stopAutoRefresh } } as unknown as DbClient, stopAutoRefresh };
    }

    /** `buildContext` as it answers once `lost`'s session is gone. */
    function contextLosing(lost: DbClient) {
      return vi.fn(
        async (supabase: DbClient, appUrl: string): Promise<ToolResult<ToolContext>> =>
          supabase === lost
            ? { ok: false, error: NOT_SIGNED_IN }
            : { ok: true, data: { supabase, appUrl } as unknown as ToolContext },
      );
    }

    it("stops the old client, signs in again once, and retries the call", async () => {
      const old = droppableClient("old");
      const fresh = droppableClient("fresh");
      const connect = connectWith(old.client, fresh.client);
      const context = contextLosing(old.client);
      const connection = createConnection(connect, APP_URL, context);

      const result = await connection.getContext();

      expect(result).toEqual({ ok: true, data: { supabase: fresh.client, appUrl: APP_URL } });
      expect(connect).toHaveBeenCalledTimes(2);
      expect(old.stopAutoRefresh).toHaveBeenCalledTimes(1);
      expect(fresh.stopAutoRefresh).not.toHaveBeenCalled();
      // Later calls use the new client, with no further sign-in.
      expect((await connection.getContext()).ok).toBe(true);
      expect(connect).toHaveBeenCalledTimes(2);
    });

    it("stops the old client's refresh timer before signing in again", async () => {
      const order: string[] = [];
      const old = droppableClient("old");
      old.stopAutoRefresh.mockImplementation(async () => {
        order.push("stop");
      });
      const fresh = droppableClient("fresh");
      let call = 0;
      const connect = vi.fn(async () => {
        if (call++ === 0) return old.client;
        order.push("connect");
        return fresh.client;
      });
      const connection = createConnection(connect, APP_URL, contextLosing(old.client));

      await connection.getContext();

      expect(order).toEqual(["stop", "connect"]);
    });

    it("turns a refused sign-in into the sticky run-setup answer, with no further attempts", async () => {
      const old = droppableClient("old");
      const connect = connectWith(old.client, new SetupRequiredError(REFUSED));
      const context = contextLosing(old.client);
      const connection = createConnection(connect, APP_URL, context);

      for (let i = 0; i < 3; i++) {
        expect(await connection.getContext()).toEqual({ ok: false, error: REFUSED });
      }
      expect(connect).toHaveBeenCalledTimes(2);
      expect(context).toHaveBeenCalledTimes(1);
    });

    it("shares one sign-in between calls that find the session gone together", async () => {
      const old = droppableClient("old");
      const fresh = droppableClient("fresh");
      let signIn!: (client: DbClient) => void;
      let call = 0;
      const connect = vi.fn(() =>
        call++ === 0
          ? Promise.resolve(old.client)
          : new Promise<DbClient>((resolve) => (signIn = resolve)),
      );
      const context = contextLosing(old.client);
      const connection = createConnection(connect, APP_URL, context);

      // Every call finds the old client's session gone while the sign-in is open.
      const calls = [connection.getContext(), connection.getContext(), connection.getContext()];
      await vi.waitFor(() => expect(context).toHaveBeenCalledTimes(3));
      await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
      signIn(fresh.client);

      const results = await Promise.all(calls);

      expect(results.every((result) => result.ok)).toBe(true);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(old.stopAutoRefresh).toHaveBeenCalledTimes(1);
    });

    it("signs in again at most once per call", async () => {
      const old = droppableClient("old");
      const fresh = droppableClient("fresh");
      const connect = connectWith(old.client, fresh.client);
      const context = vi.fn(async () => ({ ok: false as const, error: NOT_SIGNED_IN }));
      const connection = createConnection(connect, APP_URL, context);

      expect(await connection.getContext()).toEqual({ ok: false, error: NOT_SIGNED_IN });
      expect(connect).toHaveBeenCalledTimes(2);
      expect(context).toHaveBeenCalledTimes(2);
    });

    it("answers an outage while signing in again, and retries on a later call", async () => {
      const old = droppableClient("old");
      const fresh = droppableClient("fresh");
      const connect = connectWith(old.client, unavailable(), fresh.client);
      const connection = createConnection(connect, APP_URL, contextLosing(old.client));

      expect(await connection.getContext()).toEqual({
        ok: false,
        error: "Can't reach Dinner & Groceries right now; try again shortly",
      });
      expect((await connection.getContext()).ok).toBe(true);
      expect(connect).toHaveBeenCalledTimes(3);
    });

    it("logs that it is signing in again, with no value", async () => {
      const old = droppableClient("old");
      const connection = createConnection(
        connectWith(old.client, droppableClient("fresh").client),
        APP_URL,
        contextLosing(old.client),
      );

      await connection.getContext();

      expect(stderrText()).toContain(SIGNING_IN_AGAIN_LOG);
    });
  });

  describe("when setup hasn't been run", () => {
    it("answers every call with SetupRequiredError's message, and never retries", async () => {
      const connect = connectWith(new SetupRequiredError(SETUP_FIRST));
      const context = contextSpy();
      const connection = createConnection(connect, APP_URL, context);

      for (let i = 0; i < 3; i++) {
        expect(await connection.getContext()).toEqual({ ok: false, error: SETUP_FIRST });
      }
      expect(connect).toHaveBeenCalledTimes(1);
      expect(context).not.toHaveBeenCalled();
    });

    it("has the runbook pointer as its copy", () => {
      expect(SETUP_FIRST).toBe("Run the setup command first: see docs/runbooks/mcp-companion.md");
    });

    it("keeps a refused sign-in's own run-setup message", async () => {
      const refused = "The assistant's sign-in was refused; run setup again";
      const connection = createConnection(
        connectWith(new SetupRequiredError(refused)),
        APP_URL,
        contextSpy(),
      );

      expect(await connection.getContext()).toEqual({ ok: false, error: refused });
    });

    it.each([
      ["a locked or failing Keychain", "Keychain unavailable"],
      ["an unreadable item", "Keychain item unreadable; run setup again"],
    ])("reads %s as run setup first, and never retries", async (_case, message) => {
      const connect = connectWith(new KeychainError(message));
      const connection = createConnection(connect, APP_URL, contextSpy());

      expect(await connection.getContext()).toEqual({ ok: false, error: SETUP_FIRST });
      expect(await connection.getContext()).toEqual({ ok: false, error: SETUP_FIRST });
      expect(connect).toHaveBeenCalledTimes(1);
    });
  });

  describe("when the app can't be reached at startup", () => {
    it("retries on the next call, and then works", async () => {
      const connect = connectWith(unavailable(), CLIENT);
      const context = contextSpy();
      const connection = createConnection(connect, APP_URL, context);
      await vi.waitFor(() => expect(stderr).toHaveBeenCalled());

      const result = await connection.getContext();

      expect(result.ok).toBe(true);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(context).toHaveBeenCalledWith(CLIENT, APP_URL);

      await connection.getContext();
      expect(connect).toHaveBeenCalledTimes(2);
    });

    it("tries at most once per call, and answers the outage message", async () => {
      const connect = connectWith(unavailable());
      const connection = createConnection(connect, APP_URL, contextSpy());
      await vi.waitFor(() => expect(stderr).toHaveBeenCalled());

      for (let i = 0; i < 3; i++) {
        expect(await connection.getContext()).toEqual({
          ok: false,
          error: "Can't reach Dinner & Groceries right now; try again shortly",
        });
      }
      expect(connect).toHaveBeenCalledTimes(1 + 3);
    });

    it("doesn't retry for a call that waited on the startup attempt", async () => {
      let fail!: (error: Error) => void;
      const connect = vi.fn(
        () => new Promise<DbClient>((_resolve, reject) => (fail = reject)),
      );
      const connection = createConnection(connect, APP_URL, contextSpy());

      const waiting = connection.getContext();
      fail(unavailable());

      expect((await waiting).ok).toBe(false);
      expect(connect).toHaveBeenCalledTimes(1);
    });

    it("shares one retry between calls made together", async () => {
      const connect = connectWith(unavailable());
      const connection = createConnection(connect, APP_URL, contextSpy());
      await vi.waitFor(() => expect(stderr).toHaveBeenCalled());

      await Promise.all([connection.getContext(), connection.getContext()]);

      expect(connect).toHaveBeenCalledTimes(2);
    });
  });

  it("answers an unexplained startup failure with the generic copy, and retries it", async () => {
    const connect = connectWith(new Error("Invalid supabaseUrl: password=hunter2"), CLIENT);
    const connection = createConnection(connect, APP_URL, contextSpy());
    // The startup attempt fails; a call that waits on it gets its message.
    const first = await connection.getContext();

    expect(first).toEqual({ ok: false, error: TOOL_FAILED });
    expect((await connection.getContext()).ok).toBe(true);
  });

  it("logs each failed attempt by class only, never its message", async () => {
    const connection = createConnection(
      connectWith(Object.assign(new Error("password=hunter2"), { status: 500 })),
      APP_URL,
      contextSpy(),
    );
    await connection.getContext();

    expect(stderrText()).toContain("Error");
    expect(stderrText()).toContain("500");
    expect(stderrText()).not.toContain("hunter2");
  });

  it("logs a startup outage so a wrong URL can be told apart", async () => {
    const connection = createConnection(connectWith(unavailable()), APP_URL, contextSpy());
    await connection.getContext();

    expect(stderrText()).toContain("ServiceUnavailableError");
  });

  it("logs the cause's class and status, never its text or URL", async () => {
    const cause = new AuthRetryableFetchError(
      "fetch failed: https://x.supabase.co/auth/v1/token?grant_type=password&refresh_token=rt-SECRET",
      503,
    );
    const outage = new ServiceUnavailableError(
      "Can't reach Dinner & Groceries right now; try again shortly",
      { cause },
    );
    const connection = createConnection(connectWith(outage), APP_URL, contextSpy());
    await connection.getContext();

    expect(stderrText()).toContain(
      "Couldn't start the assistant's session: ServiceUnavailableError cause=(AuthRetryableFetchError status=503)",
    );
    expect(stderrText()).not.toContain("rt-SECRET");
    expect(stderrText()).not.toContain("grant_type");
  });
});

describe("assistantConnector", () => {
  const CONFIG: McpConfig = {
    supabaseUrl: "http://127.0.0.1:54321",
    anonKey: "anon",
    appUrl: APP_URL,
    keychainService: "svc",
  };

  it("creates the assistant client from the config and store", async () => {
    const store = new MemoryStore();
    const create = vi.fn(async () => CLIENT);

    const client = await assistantConnector(CONFIG, store, create)();

    expect(client).toBe(CLIENT);
    expect(create).toHaveBeenCalledWith(CONFIG, store, expect.any(Object));
  });

  // It fires on a failed read as well as a failed save.
  it("has copy that covers any Keychain failure, not only a save", () => {
    expect(STORAGE_FAILURE_LOG).toBe(
      "Couldn't use the Keychain for the assistant's session; carrying on with the one in memory.",
    );
  });

  it("logs a later Keychain failure as a fixed line, with no value", async () => {
    let options: AssistantClientOptions = {};
    const create = vi.fn(
      async (_config: McpConfig, _store: unknown, given?: AssistantClientOptions) => {
        options = given ?? {};
        return CLIENT;
      },
    );
    await assistantConnector(CONFIG, new MemoryStore(), create)();

    options.onStorageFailure?.(new KeychainError("Keychain unavailable"));

    expect(stderrText()).toContain(STORAGE_FAILURE_LOG);
    expect(stderrText().endsWith("\n")).toBe(true);
  });
});
