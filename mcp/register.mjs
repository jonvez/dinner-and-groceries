/**
 * Entry hook for running the MCP server straight from TypeScript:
 *   node --import <repo>/mcp/register.mjs <repo>/mcp/<entry>.ts
 */
import { registerHooks } from "node:module";

import { resolve } from "./alias-loader.mjs";

registerHooks({ resolve });
