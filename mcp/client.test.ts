// @vitest-environment node
import { createClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SetupRequiredError, createAssistantClient } from "./client";
import type { DbClient } from "./client";
import type { McpConfig } from "./config";
import { KeychainError, MemoryStore } from "./secret-store";

const CONFIG: McpConfig = {
  supabaseUrl: "http://supabase.test",
  anonKey: "anon-key",
  appUrl: "http://app.test",
  keychainService: "test-service",
};
const EMAIL = "assistant-address@example.test";
const PASSWORD = "assistant-password-value";
const RAW_AUTH_TEXT = "Invalid login credentials";

const SETUP_FIRST =
  "Run the setup command first: see docs/runbooks/mcp-companion.md";
const SIGN_IN_REFUSED =
  "The assistant's sign-in was refused; run setup again";

async function storeWithCredentials() {
  const store = new MemoryStore();
  await store.set("email", EMAIL);
  await store.set("password", PASSWORD);
  return store;
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a rejection");
}

const consoleOutput: string[] = [];

beforeEach(() => {
  consoleOutput.length = 0;
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleOutput.push(
        args
          .map((arg) =>
            arg instanceof Error
              ? `${arg.message} ${arg.stack} ${JSON.stringify(arg)}`
              : JSON.stringify(arg),
          )
          .join(" "),
      );
    });
  }
});

afterEach(() => {
  const logged = consoleOutput.join("\n");
  expect(logged).not.toContain(PASSWORD);
  expect(logged).not.toContain(EMAIL);
  // The fake backend's tokens, which supabase-js must not log either.
  expect(logged).not.toMatch(/(access|refresh)-(first|fresh|stale|rejected)/);
  vi.restoreAllMocks();
});

function expectSetupError(error: Error, message: string) {
  expect(error).toBeInstanceOf(SetupRequiredError);
  expect(error.message).toBe(message);
  expect(error.cause).toBeUndefined();
  const shown = `${error.message}\n${error.stack}\n${JSON.stringify(error)}`;
  for (const hidden of [PASSWORD, EMAIL, RAW_AUTH_TEXT]) {
    expect(shown).not.toContain(hidden);
  }
}

type FakeAuth = {
  session?: object | null;
  userError?: Error | null;
  signInError?: Error | null;
};

function fakeDeps({
  session = null,
  userError = null,
  signInError = null,
}: FakeAuth = {}) {
  const auth = {
    getSession: vi.fn(async () => ({ data: { session }, error: null })),
    getUser: vi.fn(async () => ({ data: { user: null }, error: userError })),
    signInWithPassword: vi.fn(async () => ({
      data: {},
      error: signInError,
    })),
  };
  const client = { auth } as unknown as DbClient;
  const create = vi.fn(() => client);
  return {
    auth,
    client,
    create,
    deps: { createClient: create as unknown as typeof createClient },
  };
}

describe("createAssistantClient", () => {
  it("builds a client whose session persists through the secret store", async () => {
    const { create, deps } = fakeDeps({ session: {} });

    await createAssistantClient(CONFIG, new MemoryStore(), deps);

    expect(create).toHaveBeenCalledExactlyOnceWith(
      CONFIG.supabaseUrl,
      CONFIG.anonKey,
      {
        auth: {
          storage: {
            getItem: expect.any(Function),
            setItem: expect.any(Function),
            removeItem: expect.any(Function),
          },
          storageKey: "session",
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: false,
        },
      },
    );
  });

  it("keeps supabase-js's side keys away from the stored session", async () => {
    const store = await storeWithCredentials();
    await store.set("session", "stored-session");
    const calls = (["get", "set", "delete"] as const).map((method) =>
      vi.spyOn(store, method),
    );
    const { create, deps } = fakeDeps({ session: {} });
    await createAssistantClient(CONFIG, store, deps);
    const [, , options] = create.mock.calls[0] as unknown as Parameters<
      typeof createClient
    >;
    const storage = options!.auth!.storage!;

    await storage.setItem("session-code-verifier", "verifier");
    await expect(
      Promise.resolve(storage.getItem("session-code-verifier")),
    ).resolves.toBe("verifier");
    await storage.removeItem("session-code-verifier");
    await storage.removeItem("session-user");
    await expect(
      Promise.resolve(storage.getItem("session-user")),
    ).resolves.toBeNull();

    for (const call of calls) expect(call).not.toHaveBeenCalled();
    await expect(
      Promise.resolve(storage.getItem("session")),
    ).resolves.toBe("stored-session");
  });

  it("uses a stored session without signing in or reading credentials", async () => {
    const store = await storeWithCredentials();
    const reads = vi.spyOn(store, "get");
    const { auth, client, deps } = fakeDeps({ session: {} });

    await expect(createAssistantClient(CONFIG, store, deps)).resolves.toBe(
      client,
    );

    expect(auth.getUser).toHaveBeenCalledTimes(1);
    expect(auth.signInWithPassword).not.toHaveBeenCalled();
    expect(reads).not.toHaveBeenCalled();
  });

  it.each([
    ["there is no session", { session: null }],
    [
      "the session is no longer good",
      { session: {}, userError: new Error("refresh token revoked") },
    ],
  ])("signs in with the stored credentials when %s", async (_, state) => {
    const { auth, client, deps } = fakeDeps(state);

    await expect(
      createAssistantClient(CONFIG, await storeWithCredentials(), deps),
    ).resolves.toBe(client);

    expect(auth.signInWithPassword).toHaveBeenCalledExactlyOnceWith({
      email: EMAIL,
      password: PASSWORD,
    });
  });

  it.each(["email", "password"])(
    "asks for setup when the stored %s is missing",
    async (account) => {
      const store = await storeWithCredentials();
      await store.delete(account);
      const { auth, deps } = fakeDeps();

      const error = await rejection(createAssistantClient(CONFIG, store, deps));

      expectSetupError(error, SETUP_FIRST);
      expect(auth.signInWithPassword).not.toHaveBeenCalled();
    },
  );

  it("says the sign-in was refused, without the raw auth error", async () => {
    const { deps } = fakeDeps({
      signInError: new Error(`${RAW_AUTH_TEXT} for ${EMAIL} / ${PASSWORD}`),
    });

    const error = await rejection(
      createAssistantClient(CONFIG, await storeWithCredentials(), deps),
    );

    expectSetupError(error, SIGN_IN_REFUSED);
  });

  it("treats a sign-in that throws the same way", async () => {
    const { auth, deps } = fakeDeps();
    auth.signInWithPassword.mockRejectedValue(
      new Error(`${RAW_AUTH_TEXT} for ${EMAIL} / ${PASSWORD}`),
    );

    const error = await rejection(
      createAssistantClient(CONFIG, await storeWithCredentials(), deps),
    );

    expectSetupError(error, SIGN_IN_REFUSED);
  });

  it("passes on a Keychain failure while reading credentials", async () => {
    const store = await storeWithCredentials();
    vi.spyOn(store, "get").mockRejectedValue(
      new KeychainError("Keychain unavailable"),
    );
    const { deps } = fakeDeps();

    const error = await rejection(createAssistantClient(CONFIG, store, deps));

    expect(error).toBeInstanceOf(KeychainError);
  });
});

/**
 * The real supabase-js client over a fake `fetch`: proves how this version
 * calls `auth.storage`, with no network.
 */
describe("createAssistantClient with the real supabase-js", () => {
  const clients: DbClient[] = [];

  afterEach(async () => {
    await Promise.all(clients.map((c) => c.auth.stopAutoRefresh()));
    clients.length = 0;
  });

  const USER = { id: "user-id", aud: "authenticated", email: EMAIL };

  function json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  function refused(errorCode: string, message: string) {
    return json({ code: 400, error_code: errorCode, msg: message }, 400);
  }

  function session(label: string, expiresInSeconds = 3600) {
    return {
      access_token: `access-${label}`,
      refresh_token: `refresh-${label}`,
      token_type: "bearer",
      expires_in: expiresInSeconds,
      expires_at: Math.floor(Date.now() / 1000) + expiresInSeconds,
      user: USER,
    };
  }

  function fakeBackend(routes: Partial<Record<string, () => Response>>) {
    const requests: string[] = [];
    const fakeFetch = async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const route = `${url.pathname}${url.search}`;
      requests.push(route);
      const respond = routes[route];
      if (!respond) throw new Error(`unexpected request: ${route}`);
      return respond();
    };
    const create = ((url, key, options) => {
      const client = createClient(url, key, {
        ...options,
        global: { fetch: fakeFetch },
      });
      clients.push(client as unknown as DbClient);
      return client;
    }) as typeof createClient;
    return { requests, deps: { createClient: create } };
  }

  const PASSWORD_GRANT = "/auth/v1/token?grant_type=password";
  const REFRESH_GRANT = "/auth/v1/token?grant_type=refresh_token";

  async function storedSession(store: MemoryStore) {
    return JSON.parse((await store.get("session")) ?? "null");
  }

  it("signs in once, keeps the session in the store, then reuses it", async () => {
    const store = await storeWithCredentials();
    const writes = vi.spyOn(store, "set");
    const { requests, deps } = fakeBackend({
      [PASSWORD_GRANT]: () => json(session("first")),
      "/auth/v1/user": () => json(USER),
    });

    await createAssistantClient(CONFIG, store, deps);

    expect(requests).toEqual([PASSWORD_GRANT]);
    expect((await storedSession(store)).refresh_token).toBe("refresh-first");

    await createAssistantClient(CONFIG, store, deps);

    expect(requests).toEqual([PASSWORD_GRANT, "/auth/v1/user"]);
    // Only the session account is ever written.
    expect(new Set(writes.mock.calls.map(([account]) => account))).toEqual(
      new Set(["session"]),
    );
  });

  it("signs in again when the refresh token has been revoked", async () => {
    const store = await storeWithCredentials();
    await store.set("session", JSON.stringify(session("stale", -60)));
    const { requests, deps } = fakeBackend({
      [REFRESH_GRANT]: () =>
        refused("refresh_token_not_found", "Invalid Refresh Token"),
      [PASSWORD_GRANT]: () => json(session("fresh")),
    });

    await createAssistantClient(CONFIG, store, deps);

    expect(requests).toContain(REFRESH_GRANT);
    expect(requests.at(-1)).toBe(PASSWORD_GRANT);
    expect((await storedSession(store)).refresh_token).toBe("refresh-fresh");
  });

  it("signs in again when the server rejects the access token", async () => {
    const store = await storeWithCredentials();
    await store.set("session", JSON.stringify(session("rejected")));
    const { requests, deps } = fakeBackend({
      "/auth/v1/user": () => refused("session_not_found", "Session not found"),
      [PASSWORD_GRANT]: () => json(session("fresh")),
    });

    await createAssistantClient(CONFIG, store, deps);

    expect(requests).toEqual(["/auth/v1/user", PASSWORD_GRANT]);
    // supabase-js also removes side keys; those must not drop the new session.
    expect((await storedSession(store)).refresh_token).toBe("refresh-fresh");
  });

  it("reports a refused password without the raw auth error", async () => {
    const { deps } = fakeBackend({
      [PASSWORD_GRANT]: () => refused("invalid_credentials", RAW_AUTH_TEXT),
    });

    const error = await rejection(
      createAssistantClient(CONFIG, await storeWithCredentials(), deps),
    );

    expectSetupError(error, SIGN_IN_REFUSED);
  });

  it("never writes to localStorage", async () => {
    const localStorage = {
      getItem: vi.fn(),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    };
    vi.stubGlobal("localStorage", localStorage);
    const { deps } = fakeBackend({
      [PASSWORD_GRANT]: () => json(session("first")),
    });

    await createAssistantClient(CONFIG, await storeWithCredentials(), deps);

    for (const method of Object.values(localStorage)) {
      expect(method).not.toHaveBeenCalled();
    }
    vi.unstubAllGlobals();
  });

  /**
   * supabase-js reads storage from a listener it starts in its constructor and
   * never awaits, so a storage call that rejects kills a Node process.
   */
  describe("when the Keychain fails", () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);

    beforeEach(() => {
      unhandled.length = 0;
      process.on("unhandledRejection", record);
    });

    afterEach(async () => {
      // Let supabase-js's background work finish before looking.
      await new Promise((resolve) => setTimeout(resolve, 20));
      process.off("unhandledRejection", record);
      expect(unhandled).toEqual([]);
    });

    const locked = () =>
      Promise.reject(new KeychainError("Keychain unavailable"));

    it("surfaces a locked Keychain, with no request made", async () => {
      const store = await storeWithCredentials();
      vi.spyOn(store, "get").mockImplementation(locked);
      const { requests, deps } = fakeBackend({});

      const error = await rejection(createAssistantClient(CONFIG, store, deps));

      expect(error).toBeInstanceOf(KeychainError);
      expect(error.message).toBe("Keychain unavailable");
      expect(requests).toEqual([]);
    });

    // A Keychain that can't save is not a bad password.
    it("reports a new session that can't be saved", async () => {
      const store = await storeWithCredentials();
      vi.spyOn(store, "set").mockImplementation(locked);
      const { deps } = fakeBackend({
        [PASSWORD_GRANT]: () => json(session("first")),
      });

      const error = await rejection(createAssistantClient(CONFIG, store, deps));

      expect(error).toBeInstanceOf(KeychainError);
    });

    it("reports a refreshed session that can't be saved", async () => {
      const store = await storeWithCredentials();
      await store.set("session", JSON.stringify(session("stale", -60)));
      vi.spyOn(store, "set").mockImplementation(locked);
      const { deps } = fakeBackend({
        [REFRESH_GRANT]: () => json(session("refreshed")),
        [PASSWORD_GRANT]: () => json(session("fresh")),
        "/auth/v1/user": () => json(USER),
      });

      const error = await rejection(createAssistantClient(CONFIG, store, deps));

      expect(error).toBeInstanceOf(KeychainError);
    });

    it("reports a dead session that can't be removed", async () => {
      const store = await storeWithCredentials();
      await store.set("session", JSON.stringify(session("stale", -60)));
      vi.spyOn(store, "delete").mockImplementation(locked);
      const { deps } = fakeBackend({
        [REFRESH_GRANT]: () =>
          refused("refresh_token_not_found", "Invalid Refresh Token"),
        [PASSWORD_GRANT]: () => json(session("fresh")),
      });

      const error = await rejection(createAssistantClient(CONFIG, store, deps));

      expect(error).toBeInstanceOf(KeychainError);
    });

    // Falling back to "no session" would send requests as nobody.
    it("keeps the session it has if the Keychain locks later", async () => {
      const store = await storeWithCredentials();
      const { deps } = fakeBackend({
        [PASSWORD_GRANT]: () => json(session("first")),
      });
      const client = await createAssistantClient(CONFIG, store, deps);
      vi.spyOn(store, "get").mockImplementation(locked);

      const { data, error } = await client.auth.getSession();

      expect(error).toBeNull();
      expect(data.session?.access_token).toBe("access-first");
    });

    it("still notices a session removed from the Keychain", async () => {
      const store = await storeWithCredentials();
      const { deps } = fakeBackend({
        [PASSWORD_GRANT]: () => json(session("first")),
      });
      const client = await createAssistantClient(CONFIG, store, deps);
      await store.delete("session");

      const { data } = await client.auth.getSession();

      expect(data.session).toBeNull();
    });
  });
});
