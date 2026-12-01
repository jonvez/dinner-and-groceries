// @vitest-environment node
/**
 * The real setup command, with its input closed at once (as with `< /dev/null`,
 * or a pipe that ends): it must fail, not report success after doing nothing.
 * It stops at the first prompt, so it never reaches the Keychain or the network.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { INPUT_ENDED } from "./setup-flow";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function runSetupWithNoInput() {
  const child = spawn(process.execPath, ["--import", "./mcp/register.mjs", "mcp/setup.ts"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DG_SUPABASE_URL: "http://127.0.0.1:9",
      DG_SUPABASE_ANON_KEY: "dummy-anon-key",
      DG_APP_URL: "http://127.0.0.1:9",
      DG_KEYCHAIN_SERVICE: `dg-setup-eof-test-${randomUUID()}`,
    },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("the setup command with no input", () => {
  it("exits non-zero and says the input ended", async () => {
    const { code, stdout, stderr } = await runSetupWithNoInput();

    expect(stdout).toContain("Assistant account email: ");
    expect(stderr).toContain(INPUT_ENDED);
    expect(code).toBe(1);
  }, 20_000);
});
