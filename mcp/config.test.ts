// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

import { readConfig } from "./config";

const ENV = {
  DG_SUPABASE_URL: "https://project.supabase.test",
  DG_SUPABASE_ANON_KEY: "anon-key-value",
  DG_APP_URL: "https://app.example.test",
};

afterEach(() => vi.unstubAllEnvs());

describe("readConfig", () => {
  it("reads the required values and defaults the Keychain service", () => {
    expect(readConfig(ENV)).toEqual({
      supabaseUrl: ENV.DG_SUPABASE_URL,
      anonKey: ENV.DG_SUPABASE_ANON_KEY,
      appUrl: ENV.DG_APP_URL,
      keychainService: "dinner-and-groceries-mcp",
    });
  });

  it("lets DG_KEYCHAIN_SERVICE override the default", () => {
    const config = readConfig({ ...ENV, DG_KEYCHAIN_SERVICE: "dg-local" });

    expect(config.keychainService).toBe("dg-local");
  });

  it("ignores a blank DG_KEYCHAIN_SERVICE", () => {
    const config = readConfig({ ...ENV, DG_KEYCHAIN_SERVICE: "  " });

    expect(config.keychainService).toBe("dinner-and-groceries-mcp");
  });

  it("names every missing variable", () => {
    expect(() => readConfig({})).toThrow(
      /DG_SUPABASE_URL, DG_SUPABASE_ANON_KEY, DG_APP_URL/,
    );
  });

  it("names a blank variable, and never prints any value", () => {
    let message = "";
    try {
      readConfig({ ...ENV, DG_APP_URL: " " });
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toContain("DG_APP_URL");
    expect(message).not.toContain("DG_SUPABASE_URL");
    expect(message).not.toContain(ENV.DG_SUPABASE_URL);
    expect(message).not.toContain(ENV.DG_SUPABASE_ANON_KEY);
  });

  it("reads process.env by default", () => {
    for (const [name, value] of Object.entries(ENV)) vi.stubEnv(name, value);

    expect(readConfig().appUrl).toBe(ENV.DG_APP_URL);
  });
});
