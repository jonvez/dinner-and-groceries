/**
 * The shapes every MCP tool shares. A tool is a thin wrapper over the app's
 * pure cores: it gets a `ToolContext` (never builds a client of its own) and
 * answers with a `ToolResult`, whose error is always copy written here, never
 * raw database or auth text.
 */
import type { z } from "zod";

import type { Actor } from "@/app/board/actor";

import type { DbClient } from "../client";

export type ToolContext = { supabase: DbClient; actor: Actor; appUrl: string };

export type ToolResult<T> = { ok: true; data: T } | { ok: false; error: string };

export type ToolDef<S extends z.ZodRawShape = z.ZodRawShape> = {
  name: string;
  description: string;
  inputSchema: S;
  handler: (
    ctx: ToolContext,
    input: z.infer<z.ZodObject<S>>,
  ) => Promise<ToolResult<unknown>>;
};
