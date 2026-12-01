// @vitest-environment node
import {
  AuthApiError,
  AuthRetryableFetchError,
  AuthSessionMissingError,
  createClient,
} from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ServiceUnavailableError,
  SetupRequiredError,
  createAssistantClient,
} from "./client";
import type { DbClient } from "./client";
import type { McpConfig } from "./config";
import { describeError } from "./log";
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
const UNAVAILABLE =
  "Can't reach Dinner & Groceries right now; try again shortly";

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

/**
 * The error a person sees: fixed copy. Its cause, the library's own error, is
 * kept for `describeError` alone, and is never enumerable, so it can't ride
 * along in JSON.
 */
function expectSetupError(error: Error, message: string, cause?: unknown) {
  expect(error).toBeInstanceOf(SetupRequiredError);
  expect(error.message).toBe(message);
  expect(error.cause).toEqual(cause);
  expect(Object.keys(error)).not.toContain("cause");
  const shown = `${error.message}\n${error.stack}\n${JSON.stringify(error)}`;
  for (const hidden of [PASSWORD, EMAIL, RAW_AUTH_TEXT]) {
    expect(shown).not.toContain(hidden);
  }
}

/** An outage: nothing anyone can fix by running setup again. */
function expectUnavailable(error: Error, cause: unknown) {
  expect(error).toBeInstanceOf(ServiceUnavailableError);
  expect(error.message).toBe(UNAVAILABLE);
  expect(error.cause).toEqual(cause);
  expect(Object.keys(error)).not.toContain("cause");
  const shown = `${error.message}\n${error.stack}\n${JSON.stringify(error)}`;
  for (const hidden of [PASSWORD, EMAIL, RAW_AUTH_TEXT]) {
    expect(shown).not.toContain(hidden);
  }
}

/** What auth-js 2.118 returns for each kind of failure. */
const NETWORK_DOWN = () => new AuthRetryableFetchError("fetch failed", 0);
const SERVER_DOWN = () => new AuthRetryableFetchError("Service Unavailable", 503);
const RATE_LIMITED = () =>
  new AuthApiError("Too many requests", 429, "over_request_rate_limit");
const SERVER_ERROR = () => new AuthApiError("Internal error", 500, undefined);
const OUTAGES = [
  ["the network is down", NETWORK_DOWN],
  ["the server is down (503)", SERVER_DOWN],
  ["it is rate limited (429)", RATE_LIMITED],
  ["the server errs (500)", SERVER_ERROR],
] as const;

type FakeAuth = {
  session?: object | null;
  sessionError?: Error | null;
  userError?: Error | null;
  signInError?: Error | null;
};

function fakeDeps({
  session = null,
  sessionError = null,
  userError = null,
  signInError = null,
}: FakeAuth = {}) {
  const auth = {
    getSession: vi.fn(async () => ({
      data: { session },
      error: sessionError,
    })),
    getUser: vi.fn(async () => ({ data: { user: null }, error: userError })),
    signInWithPassword: vi.fn(async () => ({
      data: {},
      error: signInError,
    })),
    signOut: vi.fn(async () => ({ error: null })),
    stopAutoRefresh: vi.fn(async () => {}),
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
          // The user object stays in memory, out of the Keychain item.
          userStorage: {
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

  // auth-js's debug output prints the session, tokens and all.
  it("never turns on supabase-js's debug output", async () => {
    const { create, deps } = fakeDeps({ session: {} });

    await createAssistantClient(CONFIG, new MemoryStore(), deps);

    const [, , options] = create.mock.calls[0] as unknown as Parameters<
      typeof createClient
    >;
    expect(options).not.toHaveProperty("auth.debug");
    expect(options!.auth).not.toHaveProperty("debug");
  });

  it("keeps the user object away from the secret store", async () => {
    const store = await storeWithCredentials();
    const calls = (["get", "set", "delete"] as const).map((method) =>
      vi.spyOn(store, method),
    );
    const { create, deps } = fakeDeps({ session: {} });
    await createAssistantClient(CONFIG, store, deps);
    const [, , options] = create.mock.calls[0] as unknown as Parameters<
      typeof createClient
    >;
    const userStorage = options!.auth!.userStorage!;

    await userStorage.setItem("session-user", '{"user":{}}');
    await expect(
      Promise.resolve(userStorage.getItem("session-user")),
    ).resolves.toBe('{"user":{}}');
    await userStorage.removeItem("session-user");

    for (const call of calls) expect(call).not.toHaveBeenCalled();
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
    // A client that is handed back keeps running.
    expect(auth.stopAutoRefresh).not.toHaveBeenCalled();
    expect(auth.signOut).not.toHaveBeenCalled();
  });

  it.each([
    ["there is no session", { session: null }],
    [
      "the refresh token was revoked (401)",
      {
        session: {},
        userError: new AuthApiError(
          "Invalid Refresh Token",
          401,
          "refresh_token_not_found",
        ),
      },
    ],
    [
      "the user is gone (403)",
      {
        session: {},
        userError: new AuthApiError("User not found", 403, "user_not_found"),
      },
    ],
    [
      "the server has no such session",
      { session: {}, userError: new AuthSessionMissingError() },
    ],
    [
      "the stored session was refused on refresh (400)",
      {
        session: null,
        sessionError: new AuthApiError(
          "Invalid Refresh Token",
          400,
          "refresh_token_not_found",
        ),
      },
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
      expect(auth.stopAutoRefresh).toHaveBeenCalledTimes(1);
      expect(auth.signOut).not.toHaveBeenCalled();
    },
  );

  it.each([
    [400, "invalid_credentials"],
    [401, "no_authorization"],
    [403, "user_banned"],
  ])(
    "says the sign-in was refused (%i), without the raw auth error",
    async (status, code) => {
      const signInError = new AuthApiError(
        `${RAW_AUTH_TEXT} for ${EMAIL} / ${PASSWORD}`,
        status,
        code,
      );
      const { auth, deps } = fakeDeps({ signInError });

      const error = await rejection(
        createAssistantClient(CONFIG, await storeWithCredentials(), deps),
      );

      expectSetupError(error, SIGN_IN_REFUSED, signInError);
      // So the log can tell a bad anon key (401) from a bad password (400).
      expect(describeError(error)).toBe(
        `SetupRequiredError cause=(AuthApiError status=${status} code=${code})`,
      );
      expect(auth.stopAutoRefresh).toHaveBeenCalledTimes(1);
      expect(auth.signOut).not.toHaveBeenCalled();
    },
  );

  // Only the auth server saying no means setup is needed.
  it("treats a sign-in that throws as an outage", async () => {
    const { auth, deps } = fakeDeps();
    const thrown = new Error(`${RAW_AUTH_TEXT} for ${EMAIL} / ${PASSWORD}`);
    auth.signInWithPassword.mockRejectedValue(thrown);

    const error = await rejection(
      createAssistantClient(CONFIG, await storeWithCredentials(), deps),
    );

    expectUnavailable(error, thrown);
  });

  describe.each(OUTAGES)("when %s", (_, outage) => {
    it("keeps the stored session, with no password sign-in", async () => {
      const store = await storeWithCredentials();
      const userError = outage();
      const { auth, deps } = fakeDeps({ session: {}, userError });

      const error = await rejection(createAssistantClient(CONFIG, store, deps));

      expectUnavailable(error, userError);
      // The log can tell a network failure, a 5xx and a 429 apart.
      expect(describeError(error)).toBe(`ServiceUnavailableError cause=(${describeError(userError)})`);
      expect(auth.signInWithPassword).not.toHaveBeenCalled();
      expect(auth.stopAutoRefresh).toHaveBeenCalledTimes(1);
      expect(auth.signOut).not.toHaveBeenCalled();
    });

    it("does not sign in when the stored session can't be refreshed", async () => {
      const sessionError = outage();
      const { auth, deps } = fakeDeps({ sessionError });

      const error = await rejection(
        createAssistantClient(CONFIG, await storeWithCredentials(), deps),
      );

      expectUnavailable(error, sessionError);
      expect(auth.getUser).not.toHaveBeenCalled();
      expect(auth.signInWithPassword).not.toHaveBeenCalled();
    });

    it("says so when the password sign-in fails", async () => {
      const signInError = outage();
      const { auth, deps } = fakeDeps({ signInError });

      const error = await rejection(
        createAssistantClient(CONFIG, await storeWithCredentials(), deps),
      );

      expectUnavailable(error, signInError);
      expect(auth.signInWithPassword).toHaveBeenCalledTimes(1);
      expect(auth.stopAutoRefresh).toHaveBeenCalledTimes(1);
    });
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

  function json429() {
    return json(
      { code: 429, error_code: "over_request_rate_limit", msg: RAW_AUTH_TEXT },
      429,
    );
  }

  /** Each way of not reaching Dinner & Groceries, as `fetch` sees it. */
  const UNREACHABLE: ReadonlyArray<readonly [string, () => Response]> = [
    [
      "the network is down",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
    ["the server is down (503)", () => json({ msg: RAW_AUTH_TEXT }, 503)],
    ["it is rate limited (429)", json429],
  ];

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
      stops.push(vi.spyOn(client.auth, "stopAutoRefresh"));
      return client;
    }) as typeof createClient;
    return { requests, deps: { createClient: create } };
  }

  /** `stopAutoRefresh` on each client built, in order. */
  const stops: Array<{ mock: { calls: unknown[] } }> = [];
  beforeEach(() => {
    stops.length = 0;
  });

  const PASSWORD_GRANT = "/auth/v1/token?grant_type=password";
  const REFRESH_GRANT = "/auth/v1/token?grant_type=refresh_token";
  const USER_CHECK = "/auth/v1/user";
  const LOCAL_SIGN_OUT = "/auth/v1/logout?scope=local";
  const signedOut = () => new Response(null, { status: 204 });

  /** A stored session as this client writes it: no user object. */
  function userless(label: string, expiresInSeconds = 3600) {
    const tokens: Record<string, unknown> = session(label, expiresInSeconds);
    delete tokens.user;
    return JSON.stringify(tokens);
  }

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

    expect(requests.slice(1).length).toBeGreaterThan(0);
    expect(requests.slice(1).every((route) => route === USER_CHECK)).toBe(
      true,
    );
    // Only the session account is ever written.
    expect(new Set(writes.mock.calls.map(([account]) => account))).toEqual(
      new Set(["session"]),
    );
  });

  /**
   * `security -i` reads at most 4095 bytes a line. The user object (email
   * repeated, identities, metadata) is half a session, and grows with the
   * product, so it stays out of the Keychain item.
   */
  it("stores the tokens without the user object", async () => {
    const store = await storeWithCredentials();
    const { deps } = fakeBackend({
      [PASSWORD_GRANT]: () => json(session("first")),
    });

    await createAssistantClient(CONFIG, store, deps);

    const stored = await storedSession(store);
    expect(stored).not.toHaveProperty("user");
    expect(stored).toMatchObject({
      access_token: "access-first",
      refresh_token: "refresh-first",
      expires_at: expect.any(Number),
    });
    expect(await store.get("session")).not.toContain(EMAIL);
  });

  it("restores a stored session that has no user object", async () => {
    const store = await storeWithCredentials();
    await store.set("session", userless("stored"));
    const { requests, deps } = fakeBackend({
      [USER_CHECK]: () => json(USER),
    });

    const client = await createAssistantClient(CONFIG, store, deps);

    expect(requests).not.toContain(PASSWORD_GRANT);
    expect(requests).toContain(USER_CHECK);
    const { data, error } = await client.auth.getUser();
    expect(error).toBeNull();
    expect(data.user?.id).toBe(USER.id);
    expect(await storedSession(store)).not.toHaveProperty("user");
    expect((await storedSession(store)).refresh_token).toBe("refresh-stored");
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

    expectSetupError(error, SIGN_IN_REFUSED, expect.any(AuthApiError));
    expect(describeError(error)).toBe(
      "SetupRequiredError cause=(AuthApiError status=400 code=invalid_credentials)",
    );
  });

  it("signs in again when a refresh is refused with 401", async () => {
    const store = await storeWithCredentials();
    await store.set("session", userless("stale", -60));
    const { requests, deps } = fakeBackend({
      [REFRESH_GRANT]: () =>
        json(
          {
            code: 401,
            error_code: "refresh_token_not_found",
            msg: "Invalid Refresh Token",
          },
          401,
        ),
      [PASSWORD_GRANT]: () => json(session("fresh")),
    });

    await createAssistantClient(CONFIG, store, deps);

    expect(requests).toEqual([REFRESH_GRANT, PASSWORD_GRANT]);
    expect((await storedSession(store)).refresh_token).toBe("refresh-fresh");
  });

  /**
   * "Run setup again" costs a new invite and the owner's approval: an outage
   * must never say it, nor spend a password sign-in.
   */
  describe.each(UNREACHABLE)("when %s", (_, unreachable) => {
    it("keeps the stored session and does not sign in", async () => {
      const store = await storeWithCredentials();
      await store.set("session", userless("stored"));
      const { requests, deps } = fakeBackend({ [USER_CHECK]: unreachable });

      const error = await rejection(createAssistantClient(CONFIG, store, deps));

      expectUnavailable(error, expect.anything());
      expect(requests).not.toContain(PASSWORD_GRANT);
      expect((await storedSession(store)).refresh_token).toBe(
        "refresh-stored",
      );
      expect(stops[0]!.mock.calls.length).toBeGreaterThan(0);
    });

    it("reports a password sign-in that can't get through", async () => {
      const { requests, deps } = fakeBackend({ [PASSWORD_GRANT]: unreachable });

      const error = await rejection(
        createAssistantClient(CONFIG, await storeWithCredentials(), deps),
      );

      expectUnavailable(error, expect.anything());
      expect(requests).toEqual([PASSWORD_GRANT]);
    });
  });

  // auth-js drops an expired session whose refresh got a 429, then reports no
  // session and no error: the rate limit must still not cost a password grant.
  it("does not sign in when a refresh is rate limited", async () => {
    const store = await storeWithCredentials();
    await store.set("session", userless("stale", -60));
    const { requests, deps } = fakeBackend({
      [REFRESH_GRANT]: json429,
      [PASSWORD_GRANT]: () => json(session("fresh")),
    });

    const error = await rejection(createAssistantClient(CONFIG, store, deps));

    expectUnavailable(error, expect.any(AuthApiError));
    // The rate limit, told apart from a network failure or a 5xx in the log.
    expect(describeError(error)).toBe(
      "ServiceUnavailableError cause=(AuthApiError status=429 code=over_request_rate_limit)",
    );
    expect(requests).toEqual([REFRESH_GRANT]);
  });

  it("stops a client that is refused, without signing anything out", async () => {
    const { requests, deps } = fakeBackend({
      [PASSWORD_GRANT]: () => refused("invalid_credentials", RAW_AUTH_TEXT),
    });

    await rejection(
      createAssistantClient(CONFIG, await storeWithCredentials(), deps),
    );

    expect(stops[0]!.mock.calls.length).toBeGreaterThan(0);
    expect(requests).toEqual([PASSWORD_GRANT]);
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
      const onStorageFailure = vi.fn();
      const { deps } = fakeBackend({
        [PASSWORD_GRANT]: () => json(session("first")),
        [LOCAL_SIGN_OUT]: signedOut,
      });

      const error = await rejection(
        createAssistantClient(CONFIG, store, { ...deps, onStorageFailure }),
      );

      expect(error).toBeInstanceOf(KeychainError);
      // Failures during setup are thrown, not reported.
      expect(onStorageFailure).not.toHaveBeenCalled();
    });

    // Otherwise every failed start leaves a live server session behind, and a
    // client in memory still refreshing it.
    it("signs out and stops the client whose new session can't be saved", async () => {
      const store = await storeWithCredentials();
      vi.spyOn(store, "set").mockImplementation(locked);
      const { requests, deps } = fakeBackend({
        [PASSWORD_GRANT]: () => json(session("first")),
        [LOCAL_SIGN_OUT]: signedOut,
      });

      await rejection(createAssistantClient(CONFIG, store, deps));

      expect(requests).toEqual([PASSWORD_GRANT, LOCAL_SIGN_OUT]);
      expect(stops[0]!.mock.calls.length).toBeGreaterThan(0);
      const { data } = await clients[0]!.auth.getSession();
      expect(data.session).toBeNull();
    });

    it("reports a session it can't save once set up", async () => {
      const store = await storeWithCredentials();
      const failures: Error[] = [];
      const { deps } = fakeBackend({
        [PASSWORD_GRANT]: () => json(session("first")),
        [REFRESH_GRANT]: () => json(session("refreshed")),
      });
      const client = await createAssistantClient(CONFIG, store, {
        ...deps,
        onStorageFailure: (error) => failures.push(error),
      });
      expect(failures).toEqual([]);
      vi.spyOn(store, "set").mockImplementation(locked);

      await client.auth.refreshSession();

      expect(failures).toHaveLength(1);
      expect(failures[0]).toBeInstanceOf(KeychainError);
      expect(failures[0]!.message).toBe("Keychain unavailable");
      expect(failures[0]!.cause).toBeUndefined();
    });

    it("survives a failure callback that throws", async () => {
      const store = await storeWithCredentials();
      const { deps } = fakeBackend({
        [PASSWORD_GRANT]: () => json(session("first")),
      });
      const client = await createAssistantClient(CONFIG, store, {
        ...deps,
        onStorageFailure: () => {
          throw new Error("callback broke");
        },
      });
      vi.spyOn(store, "get").mockImplementation(locked);

      const { data } = await client.auth.getSession();

      expect(data.session?.access_token).toBe("access-first");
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
