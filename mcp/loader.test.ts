// @vitest-environment node
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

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
  "@/app/grocery/sections-core",
  "@/lib/analytics/events",
  "@/lib/week/boundary",
  "@/lib/week/labels",
  "@/lib/week/open-week",
  // The tools themselves, which also import zod from mcp/node_modules.
  "@/mcp/tools/read-tools",
  "@/mcp/tools/write-tools",
  // The server's modules (Task 13), which also import the MCP SDK. The two
  // entry points run on import, so they are smoked separately, as real
  // processes: stdio-smoke.test.ts (server.ts) and setup-eof.test.ts (setup.ts).
  "@/mcp/register-tools",
  "@/mcp/connection",
  "@/mcp/prompt",
  "@/mcp/setup-flow",
];

/** Runs an inline script in plain Node with the loader registered. */
function runWithLoader(script: string, cwd: string = REPO_ROOT) {
  return spawnSync(
    process.execPath,
    ["--import", join(REPO_ROOT, "mcp/register.mjs"), "-e", script],
    { cwd, encoding: "utf8", timeout: 20_000 },
  );
}

/** A script that prints "loaded", or the error code the import failed with. */
function importOutcome(specifier: string) {
  return `import(${JSON.stringify(specifier)}).then(
    () => console.log("loaded"),
    (error) => console.log(error.code),
  );`;
}

describe("mcp TypeScript loader", () => {
  // Outside the repo, so nothing here is "repo source" to the loader.
  let outside: string;

  beforeAll(() => {
    outside = realpathSync(mkdtempSync(join(tmpdir(), "mcp-loader-")));
    writeFileSync(join(outside, "outside.mjs"), "export {};\n");
    mkdirSync(join(outside, "node_modules/dependency"), { recursive: true });
    writeFileSync(
      join(outside, "node_modules/dependency/importer.mjs"),
      'import "@/lib/week/open-week";\n',
    );
  });

  afterAll(() => rmSync(outside, { recursive: true, force: true }));

  it("lets plain Node import the app's pure cores", () => {
    const script = `Promise.all(${JSON.stringify(CORE_MODULES)}.map((m) => import(m)));`;

    const child = runWithLoader(script);

    expect(child.stderr).not.toContain("ERR_");
    expect(child.status).toBe(0);
  }, 30_000);

  // The hooks also see `require()`, so the SDK's CommonJS dependencies pass
  // through them.
  it("leaves the MCP server's dependencies loadable", () => {
    const modules = [
      "@modelcontextprotocol/sdk/server/mcp.js",
      "@modelcontextprotocol/sdk/server/stdio.js",
      "zod",
    ];
    const script = `Promise.all(${JSON.stringify(modules)}.map((m) => import(m)));`;

    const child = runWithLoader(script, join(REPO_ROOT, "mcp"));

    expect(child.stderr).not.toContain("ERR_");
    expect(child.status).toBe(0);
  }, 30_000);

  // The server speaks over stdio; launch noise on stderr lands in client logs.
  it("launches without a deprecation warning", () => {
    const child = runWithLoader(importOutcome("@/lib/week/open-week"));

    expect(child.stdout.trim()).toBe("loaded");
    expect(child.stderr).not.toContain("DeprecationWarning");
  }, 30_000);

  // Handed an escaping `@/../x`, Node would read `@/..` as a package name and
  // resolve the rest from `node_modules/`, one `../` short: so try extra ones.
  it.each(["", "../", "../../"])(
    "does not let `@/%s…` reach outside the repo root",
    (extra) => {
      const target = relative(REPO_ROOT, join(outside, "outside.mjs"));

      const child = runWithLoader(importOutcome(`@/${extra}${target}`));

      expect(child.stdout.trim()).toBe("ERR_MODULE_NOT_FOUND");
    },
    30_000,
  );

  it("does not rewrite `@/` for an importer inside node_modules", () => {
    const importer = pathToFileURL(
      join(outside, "node_modules/dependency/importer.mjs"),
    ).href;

    const child = runWithLoader(importOutcome(importer));

    expect(child.stdout.trim()).toBe("ERR_MODULE_NOT_FOUND");
  }, 30_000);
});
