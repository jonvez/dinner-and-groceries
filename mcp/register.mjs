/**
 * Entry hook for running the MCP server straight from TypeScript:
 *   node --import <repo>/mcp/register.mjs <repo>/mcp/<entry>.ts
 */
import { register } from "node:module";

register("./alias-loader.mjs", import.meta.url);
