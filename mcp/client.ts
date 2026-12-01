/**
 * A Supabase client signed in as the assistant user, so Row Level Security
 * applies to everything it does. Its session and credentials come from the
 * secret store only.
 */
import {
  createClient,
  isAuthApiError,
  isAuthSessionMissingError,
} from "@supabase/supabase-js";
import type { SupabaseClient, SupportedStorage } from "@supabase/supabase-js";

import type { Database } from "@/lib/database.types";

import type { McpConfig } from "./config";
import { KeychainError } from "./secret-store";
import type { SecretStore } from "./secret-store";

export type DbClient = SupabaseClient<Database>;

/** Only a person can fix this; the message says how. */
export class SetupRequiredError extends Error {
  override name = "SetupRequiredError";
}

/** An outage, a timeout or a rate limit: trying later is the fix, not setup. */
export class ServiceUnavailableError extends Error {
  override name = "ServiceUnavailableError";
}

export type AssistantClientOptions = {
  /** Injected in tests. */
  createClient?: typeof createClient;
  /**
   * Told of each Keychain failure after the client is returned (failures
   * before that are thrown). The session carries on in memory, but the
   * Keychain's copy may now be stale or gone. Never given a value; should not
   * throw (if it does, the error is swallowed).
   */
  onStorageFailure?: (error: KeychainError) => void;
};

/** Both the `storageKey` given to supabase-js and the store's account. */
const SESSION = "session";

function keychainUnavailable() {
  return new KeychainError("Keychain unavailable");
}

/** The outage copy, also used by the tools when `getUser()` can't reach auth. */
export const SERVICE_UNAVAILABLE_MESSAGE =
  "Can't reach Dinner & Groceries right now; try again shortly";

/**
 * The outage error. `cause` is the library's error: only `describeError` reads
 * it (class, status, code), so the log can tell a network failure, a 5xx and a
 * 429 apart. It is never shown to a person, and isn't enumerable.
 */
function serviceUnavailable(cause: unknown) {
  return new ServiceUnavailableError(SERVICE_UNAVAILABLE_MESSAGE, { cause });
}

/**
 * supabase-js's storage, backed by the secret store.
 *
 * Its methods never reject: supabase-js reads storage from a listener it starts
 * in its constructor and never awaits, so a rejection there kills the process.
 * A failure is noted for `throwIfFailed` (and later, `reportTo`), and the last
 * session seen stands in.
 *
 * supabase-js also keeps keys of its own beside the session (`session-user`,
 * PKCE verifiers): those stay in memory and can't touch the stored session.
 */
function sessionStorage(store: SecretStore) {
  const memory = new Map<string, string>();
  let failed = false;
  let report: ((error: KeychainError) => void) | undefined;
  let readFromStore = true;

  /** Runs a store call for the session; other keys have nothing to run. */
  async function persist(key: string, call: () => Promise<void>) {
    if (key !== SESSION) return;
    try {
      await call();
    } catch {
      failed = true;
      try {
        report?.(keychainUnavailable());
      } catch {
        // A throwing callback must not become a rejection here (see above).
      }
    }
  }

  const storage: SupportedStorage = {
    async getItem(key) {
      if (!readFromStore) return memory.get(key) ?? null;
      await persist(key, async () => {
        const value = await store.get(SESSION);
        if (value === null) memory.delete(SESSION);
        else memory.set(SESSION, value);
      });
      return memory.get(key) ?? null;
    },
    async setItem(key, value) {
      memory.set(key, value);
      await persist(key, () => store.set(SESSION, value));
    },
    async removeItem(key) {
      memory.delete(key);
      await persist(key, () => store.delete(SESSION));
    },
  };

  return {
    storage,
    throwIfFailed() {
      if (failed) throw keychainUnavailable();
    },
    /** From now on, tell `callback` of each failure instead. */
    reportTo(callback: ((error: KeychainError) => void) | undefined) {
      report = callback;
    },
    /**
     * Serves reads from memory alone: the session this client holds, even
     * when the Keychain refused to save it. Writes still reach the store.
     */
    stopReadingStore() {
      readFromStore = false;
    },
  };
}

/**
 * Where supabase-js keeps the user object. Without one, it stores the user
 * inside the session: about half its size, and growing with metadata and
 * identities, against the 4095-byte line `security -i` reads. The client
 * fetches the user again (`getUser()`) after a restart.
 */
function memoryStorage(): SupportedStorage {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value);
    },
    removeItem: (key) => {
      items.delete(key);
    },
  };
}

/**
 * Whether the auth server turned the assistant away: a revoked or unknown
 * session or refresh token, a deleted user, a bad password. Anything else
 * (no network, a 5xx, a 429, a reply it couldn't read) is an outage.
 */
export function isRejection(error: unknown) {
  return (
    isAuthSessionMissingError(error) ||
    (isAuthApiError(error) && [400, 401, 403].includes(error.status))
  );
}

/**
 * Why auth-js last failed to refresh. When a refresh of an expired session
 * fails with anything but a network error (a 429 included), auth-js 2.118
 * removes the session and `getSession()` then reports neither session nor
 * error; only this cache, a protected field, still knows why.
 */
function lastRefreshError(client: DbClient): unknown {
  const auth = client.auth as unknown as {
    lastRefreshFailure?: { result?: { error?: unknown } } | null;
  };
  return auth.lastRefreshFailure?.result?.error ?? null;
}

/**
 * Whether the stored session exists and the auth server still accepts it.
 *
 * @throws {ServiceUnavailableError} when the server can't say; the stored
 *   session is kept for next time.
 */
async function hasGoodSession(client: DbClient) {
  const { data, error } = await client.auth.getSession();
  const refreshError = error ?? (data.session ? null : lastRefreshError(client));
  if (refreshError) {
    if (isRejection(refreshError)) return false;
    throw serviceUnavailable(refreshError);
  }
  if (!data.session) return false;

  const { error: userError } = await client.auth.getUser();
  if (!userError) return true;
  if (isRejection(userError)) return false;
  throw serviceUnavailable(userError);
}

async function signIn(client: DbClient, store: SecretStore) {
  const email = await store.get("email");
  const password = await store.get("password");
  if (!email || !password) {
    throw new SetupRequiredError(
      "Run the setup command first: see docs/runbooks/mcp-companion.md",
    );
  }

  // The auth error is kept only as the cause, for `describeError`: nothing
  // raw reaches the user. Its status tells a bad anon key (401) from a bad
  // password (400).
  const error = await client.auth.signInWithPassword({ email, password }).then(
    (result) => result.error,
    (thrown: unknown) => thrown ?? new Error("sign-in threw"),
  );
  if (!error) return;
  if (isRejection(error)) {
    throw new SetupRequiredError(
      "The assistant's sign-in was refused; run setup again",
      { cause: error },
    );
  }
  throw serviceUnavailable(error);
}

/**
 * Leaves nothing running behind a client that is not handed back: no refresh
 * timer and, if it signed in, no session on the server or in memory.
 */
async function discard(
  client: DbClient,
  session: ReturnType<typeof sessionStorage>,
  signedIn: boolean,
) {
  await client.auth.stopAutoRefresh().catch(() => {});
  if (!signedIn) return;
  // So the sign-out finds the session to revoke, not the Keychain's copy
  // (none, if saving it is what failed).
  session.stopReadingStore();
  await client.auth.signOut({ scope: "local" }).catch(() => {});
}

/**
 * Reuses the stored session, or signs in with the stored credentials.
 *
 * After a restart `getSession()`'s `session.user` may be a stand-in that throws
 * when read: use `getUser()` or `getClaims()` for the user.
 *
 * @throws {SetupRequiredError} when there are no credentials, or the auth
 *   server refuses them.
 * @throws {ServiceUnavailableError} when the auth server can't be reached,
 *   fails, or rate-limits. The stored session is kept, unless auth-js itself
 *   dropped it (an expired one whose refresh was rate-limited).
 * @throws {KeychainError} when the secret store cannot be used.
 */
export async function createAssistantClient(
  config: McpConfig,
  store: SecretStore,
  options: AssistantClientOptions = {},
): Promise<DbClient> {
  const { createClient: create = createClient, onStorageFailure } = options;
  const session = sessionStorage(store);
  const client = create<Database>(config.supabaseUrl, config.anonKey, {
    auth: {
      storage: session.storage,
      userStorage: memoryStorage(),
      storageKey: SESSION,
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
    },
  });

  let signedIn = false;
  try {
    if (!(await hasGoodSession(client))) {
      await signIn(client, store);
      signedIn = true;
    }
    // A client whose session can't be kept is not set up.
    session.throwIfFailed();
  } catch (error) {
    await discard(client, session, signedIn);
    throw error;
  }
  session.reportTo(onStorageFailure);
  return client;
}
