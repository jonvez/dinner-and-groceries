// @vitest-environment node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * The MCP server runs the app's pure TypeScript cores under plain Node (type
 * stripping + `mcp/register.mjs`), not under a bundler. Only a real child
 * process proves that: inside Vitest, Vite resolves `@/` and strips types
 * itself, so an in-process import would pass without the loader.
 */
const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

/** Every core the MCP tools (Tasks 11–12) depend on. */
const CORE_MODULES = [
  "@/lib/recipes/save-recipe",
  "@/lib/recipes/method-parse",
  "@/app/board/actor",
  "@/app/board/actions-core",
  "@/app/board/week-core",
  "@/app/grocery/mutations-core",
  "@/app/grocery/list-core",
  "@/app/recipes/[id]/detail-core",
  "@/lib/analytics/events",
  "@/lib/week/open-week",
];

describe("mcp TypeScript loader", () => {
  it("lets plain Node import the app's pure cores", () => {
    const script = `Promise.all(${JSON.stringify(CORE_MODULES)}.map((m) => import(m)));`;

    const child = spawnSync(
      process.execPath,
      ["--import", "./mcp/register.mjs", "-e", script],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 20_000 },
    );

    expect(child.stderr).not.toContain("ERR_");
    expect(child.status).toBe(0);
  }, 30_000);
});
