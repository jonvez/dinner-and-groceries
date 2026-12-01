/**
 * Who a tool call acts as, and the error copy every tool shares.
 *
 * `buildContext` runs before every call: it checks the assistant is signed in,
 * then resolves its membership afresh, so an assistant the owner removed is
 * turned away on its next call rather than acting on a stale membership.
 *
 * Error copy is fixed here. Nothing from Postgres, PostgREST or auth reaches a
 * tool's result: an error is mapped by its class, never by its text.
 */
import { resolveActor } from "@/app/board/actor";

import {
  SERVICE_UNAVAILABLE_MESSAGE,
  ServiceUnavailableError,
  SetupRequiredError,
  isRejection,
} from "../client";
import type { DbClient } from "../client";

import { describeError, logLine } from "../log";

import { checkReads } from "./checked-client";
import type { ToolContext, ToolDef, ToolResult } from "./types";

export const NOT_A_MEMBER =
  "This assistant isn't an approved member of a household. Ask the household owner to approve it on the Household page.";

/**
 * No signed-in user. The connection signs in again with the stored password
 * before a tool answers this, so seeing it means that didn't help.
 */
export const NOT_SIGNED_IN =
  "The assistant lost its session and couldn't sign in again. Restart the MCP client; if it then says the sign-in was refused, run the setup command again.";

export const READ_FAILED = "Something went wrong reading from the app. Try again.";

export const WRITE_FAILED = "Something went wrong saving to the app. Try again.";

export const NOT_FOUND_RECIPE = "No recipe with that id in this household.";

export const BAD_DATE = "week_start must be a real date, written YYYY-MM-DD.";

/**
 * The message for an error a tool can't otherwise explain. The two errors
 * whose messages are written for people (and carry no values) keep them;
 * everything else gets the generic message: `READ_FAILED`, or the write
 * tools' `WRITE_FAILED`.
 */
export function toolErrorMessage(error: unknown, fallback: string = READ_FAILED): string {
  if (error instanceof SetupRequiredError || error instanceof ServiceUnavailableError) {
    return error.message;
  }
  return fallback;
}

export function fail(error: string): { ok: false; error: string } {
  return { ok: false, error };
}

/**
 * Resolves who the assistant is acting as, for one tool call.
 *
 * The user comes from `getUser()`, which asks the auth server, not from
 * `getSession()`: after a restart the session's user can be a stand-in, and a
 * client whose session was dropped would otherwise query as anon, where RLS
 * answers with empty results instead of errors.
 */
export async function buildContext(
  supabase: DbClient,
  appUrl: string,
): Promise<ToolResult<ToolContext>> {
  try {
    const { data, error } = await supabase.auth.getUser();
    if (error && !isRejection(error)) {
      logLine(`Couldn't verify the assistant's session: ${describeError(error)}`);
      return fail(SERVICE_UNAVAILABLE_MESSAGE);
    }
    if (!data.user) return fail(NOT_SIGNED_IN);

    const reads = checkReads(supabase);
    // resolveActor asks for the user again; hand it the one just verified, so
    // a blip on a second request can't read as "no membership".
    const verified = { data: { user: data.user }, error: null };
    const actorView = {
      auth: { getUser: async () => verified },
      from: reads.client.from.bind(reads.client),
      rpc: reads.client.rpc.bind(reads.client),
    } as unknown as Pick<DbClient, "auth" | "rpc" | "from">;
    const actor = await resolveActor(actorView);
    // resolveActor reads a failed query as "no membership"; that would send
    // the user to the owner over what was really an outage.
    if (reads.failed()) return fail(READ_FAILED);
    if (!actor) return fail(NOT_A_MEMBER);

    return { ok: true, data: { supabase, actor, appUrl } };
  } catch (error) {
    return fail(toolErrorMessage(error));
  }
}

/**
 * Types a tool for a `ToolDef[]` list, and makes its handler total: a throw
 * becomes `toolErrorMessage(error, fallback)`, never the error's own text.
 * Write tools pass `WRITE_FAILED`.
 */
export function defineTool<S extends ToolDef["inputSchema"]>(
  def: ToolDef<S>,
  fallback: string = READ_FAILED,
): ToolDef {
  const guarded: ToolDef<S> = {
    ...def,
    handler: async (ctx, input) => {
      try {
        return await def.handler(ctx, input);
      } catch (error) {
        return fail(toolErrorMessage(error, fallback));
      }
    },
  };
  // A ToolDef<S> handler takes S's input; the list holds tools of many shapes,
  // and the SDK parses each call's input with that tool's own schema.
  return guarded as unknown as ToolDef;
}
