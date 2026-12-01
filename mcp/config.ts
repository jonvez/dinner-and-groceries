/**
 * The MCP server's non-secret settings, read from its environment. Secrets are
 * never configured here: they live in the Keychain (`secret-store.ts`).
 */
export type McpConfig = {
  supabaseUrl: string;
  anonKey: string;
  appUrl: string;
  keychainService: string;
};

type EnvSource = Record<string, string | undefined>;

const DEFAULT_KEYCHAIN_SERVICE = "dinner-and-groceries-mcp";

/** @throws naming every missing or malformed variable, never a value. */
export function readConfig(env: EnvSource = process.env): McpConfig {
  const missing: string[] = [];
  const required = (name: string) => {
    const value = env[name]?.trim() ?? "";
    if (value === "") missing.push(name);
    return value;
  };

  const supabaseUrl = required("DG_SUPABASE_URL");
  const anonKey = required("DG_SUPABASE_ANON_KEY");
  const appUrl = required("DG_APP_URL");

  if (missing.length > 0) {
    throw new Error(`Missing required env var(s): ${missing.join(", ")}`);
  }

  const keychainService =
    env.DG_KEYCHAIN_SERVICE?.trim() || DEFAULT_KEYCHAIN_SERVICE;
  // It is quoted into a `security -i` command line, where a line break would
  // start another command. `KeychainStore` refuses it too, as a backstop.
  if (/\p{Cc}/u.test(keychainService)) {
    throw new Error("DG_KEYCHAIN_SERVICE must not contain control characters");
  }

  return { supabaseUrl, anonKey, appUrl, keychainService };
}
