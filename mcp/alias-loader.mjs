/**
 * Resolve hook that lets plain Node (type stripping) load the app's pure
 * TypeScript cores the way the bundler does:
 *   - `@/x` means `<repoRoot>/x`;
 *   - relative and `@/` imports may omit `.ts` or `/index.ts`;
 *   - repo `.ts` files are ES modules, although the root `package.json` has no
 *     `"type"`.
 * Dependencies (anything in `node_modules`) are left to Node.
 */
import { statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT_URL = new URL("../", import.meta.url);
const EXTENSIONLESS_SUFFIXES = [".ts", "/index.ts"];

function isRepoSource(url) {
  return (
    url.startsWith(ROOT_URL.href) &&
    !url.slice(ROOT_URL.href.length).split("/").includes("node_modules")
  );
}

function isFile(url) {
  return (
    statSync(fileURLToPath(url), { throwIfNoEntry: false })?.isFile() ?? false
  );
}

/** The file URL a repo-local specifier points at, or null if it is not one. */
function repoTarget(specifier, parentURL) {
  if (specifier.startsWith("@/")) {
    // Built from a path, so `[id]`-style folder names are escaped correctly.
    return pathToFileURL(fileURLToPath(ROOT_URL) + specifier.slice(2)).href;
  }
  const isRelative =
    specifier.startsWith("./") || specifier.startsWith("../");
  if (isRelative && parentURL && isRepoSource(parentURL)) {
    return new URL(specifier, parentURL).href;
  }
  return null;
}

function withExtension(url) {
  if (isFile(url)) return url;
  const match = EXTENSIONLESS_SUFFIXES.map((suffix) => url + suffix).find(
    isFile,
  );
  // Nothing matched: let Node report the missing module.
  return match ?? url;
}

export async function resolve(specifier, context, nextResolve) {
  const target = repoTarget(specifier, context.parentURL);
  const result = await nextResolve(
    target ? withExtension(target) : specifier,
    context,
  );
  if (isRepoSource(result.url) && result.url.endsWith(".ts")) {
    return { ...result, format: "module-typescript" };
  }
  return result;
}
