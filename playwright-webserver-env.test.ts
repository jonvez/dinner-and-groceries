// @vitest-environment node
import { execSync } from "node:child_process";

import { describe, expect, it } from "vitest";

import config from "./playwright.config";

/**
 * The app server must never hold the service-role key the E2E test setup uses
 * (issue #294, ADR 0003). Playwright starts `webServer` with
 * `{ ...process.env, ...webServer.env }`, so leaving the key out of
 * `webServer.env` does not keep it away: the command itself has to drop it.
 */
const SERVER_SCRIPT = "npm run start:standalone";

describe("playwright webServer", () => {
  it("starts the app server without the E2E service-role key", () => {
    const server = config.webServer;
    if (!server || Array.isArray(server)) {
      throw new Error("expected exactly one webServer");
    }
    expect(server.command.endsWith(SERVER_SCRIPT)).toBe(true);

    // Run the real command prefix with `env` standing in for the server, under
    // the environment Playwright would give it, and read what arrives.
    const received = execSync(server.command.replace(SERVER_SCRIPT, "env"), {
      encoding: "utf8",
      env: {
        ...process.env,
        E2E_SUPABASE_SERVICE_ROLE_KEY: "sentinel-key",
        ...server.env,
      },
    });
    const names = received.split("\n").map((line) => line.split("=")[0]);

    expect(names).toContain("NEXT_PUBLIC_SUPABASE_URL");
    expect(names).not.toContain("E2E_SUPABASE_SERVICE_ROLE_KEY");
  });
});
