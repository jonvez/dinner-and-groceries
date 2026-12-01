/**
 * A Supabase client signed in as the assistant user, so Row Level Security
 * applies to everything it does. Its session and credentials come from the
 * secret store only.
 */
import { createClient } from "@supabase/supabase-js";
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

/** Both the `storageKey` given to supabase-js and the store's account. */
const SESSION = "session";

/**
 * supabase-js's storage, backed by the secret store.
 *
 * Its methods never reject: supabase-js reads storage from a listener it starts
 * in its constructor and never awaits, so a rejection there kills the process.
 * A failure is noted for `throwIfFailed`, and the last session seen stands in.
 *
 * supabase-js also keeps keys of its own beside the session (`session-user`,
 * PKCE verifiers): those stay in memory and can't touch the stored session.
 */
function sessionStorage(store: SecretStore) {
  const memory = new Map<string, string>();
  let failed = false;

  /** Runs a store call for the session; other keys have nothing to run. */
  async function persist(key: string, call: () => Promise<void>) {
    if (key !== SESSION) return;
    try {
      await call();
    } catch {
      failed = true;
    }
  }

  const storage: SupportedStorage = {
    async getItem(key) {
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
      if (failed) throw new KeychainError("Keychain unavailable");
    },
  };
}

/** Whether the stored session exists and the auth server still accepts it. */
async function hasGoodSession(client: DbClient) {
  const { data } = await client.auth.getSession();
  if (!data.session) return false;
  const { error } = await client.auth.getUser();
  return !error;
}

async function signIn(client: DbClient, store: SecretStore) {
  const email = await store.get("email");
  const password = await store.get("password");
  if (!email || !password) {
    throw new SetupRequiredError(
      "Run the setup command first: see docs/runbooks/mcp-companion.md",
    );
  }

  // The auth error is dropped on purpose: nothing raw reaches the user.
  const refused = await client.auth.signInWithPassword({ email, password }).then(
    ({ error }) => error !== null,
    () => true,
  );
  if (refused) {
    throw new SetupRequiredError(
      "The assistant's sign-in was refused; run setup again",
    );
  }
}

/**
 * Reuses the stored session, or signs in with the stored credentials.
 *
 * @throws {SetupRequiredError} when there are no credentials, or they fail.
 * @throws {KeychainError} when the secret store cannot be used.
 */
export async function createAssistantClient(
  config: McpConfig,
  store: SecretStore,
  deps = { createClient },
): Promise<DbClient> {
  const session = sessionStorage(store);
  const client = deps.createClient<Database>(
    config.supabaseUrl,
    config.anonKey,
    {
      auth: {
        storage: session.storage,
        storageKey: SESSION,
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false,
      },
    },
  );

  if (!(await hasGoodSession(client))) await signIn(client, store);
  // A client whose session can't be kept is not set up.
  session.throwIfFailed();
  return client;
}
