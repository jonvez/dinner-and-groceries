// @vitest-environment node
import { AuthApiError, AuthRetryableFetchError, AuthSessionMissingError } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { ServiceUnavailableError, SetupRequiredError } from "../client";

import {
  NOT_A_MEMBER,
  NOT_SIGNED_IN,
  READ_FAILED,
  WRITE_FAILED,
  buildContext,
  defineTool,
  toolErrorMessage,
} from "./context";
import { RAW_ERROR, callsTo, fakeSupabase } from "./test-fakes";

const APP_URL = "https://app.example.test";

/** A fake whose actor resolves: signed in, in household h1, member m1. */
function memberTables() {
  return {
    rpc: { current_household_id: { data: "h1" } },
    tables: {
      members: { data: [{ id: "m1" }] },
      households: { data: [{ week_start_day: 0 }] },
    },
  };
}

function expectNoRawText(value: unknown) {
  const text = JSON.stringify(value);
  for (const raw of [RAW_ERROR.message, RAW_ERROR.details, RAW_ERROR.hint, RAW_ERROR.code]) {
    expect(text).not.toContain(raw);
  }
}

describe("buildContext", () => {
  it("resolves the actor and passes the client and app URL through", async () => {
    const { client } = fakeSupabase(memberTables());

    const result = await buildContext(client, APP_URL);

    expect(result).toEqual({
      ok: true,
      data: {
        supabase: client,
        actor: { householdId: "h1", memberId: "m1", weekStartDay: 0 },
        appUrl: APP_URL,
      },
    });
  });

  it("resolves the actor again on every call, so a removed assistant fails at once", async () => {
    const { client, calls } = fakeSupabase(memberTables());

    await buildContext(client, APP_URL);
    await buildContext(client, APP_URL);

    expect(callsTo(calls, "rpc:current_household_id")).toHaveLength(2);
  });

  it("answers NOT_A_MEMBER when the assistant has no membership", async () => {
    const { client } = fakeSupabase({
      rpc: { current_household_id: { data: null } },
      tables: { members: { data: [] } },
    });

    expect(await buildContext(client, APP_URL)).toEqual({ ok: false, error: NOT_A_MEMBER });
  });

  it("answers NOT_A_MEMBER when the household resolves but the member row is gone", async () => {
    const { client } = fakeSupabase({
      rpc: { current_household_id: { data: "h1" } },
      tables: { members: { data: [] } },
    });

    expect(await buildContext(client, APP_URL)).toEqual({ ok: false, error: NOT_A_MEMBER });
  });

  it("answers NOT_SIGNED_IN with no user, before any household read", async () => {
    const { client, calls } = fakeSupabase({ ...memberTables(), user: null });

    expect(await buildContext(client, APP_URL)).toEqual({ ok: false, error: NOT_SIGNED_IN });
    expect(calls).toEqual([]);
  });

  // Only reached once the connection has already signed in again and failed:
  // a restart is the next step, and setup only if the restart says refused.
  it("says to restart first, and to run setup only if the sign-in is then refused", () => {
    expect(NOT_SIGNED_IN).toBe(
      "The assistant lost its session and couldn't sign in again. Restart the MCP client; if it then says the sign-in was refused, run the setup command again.",
    );
  });

  it.each([
    ["a missing session", new AuthSessionMissingError()],
    ["a revoked token", new AuthApiError("raw auth text", 401, "refresh_token_not_found")],
    ["a deleted user", new AuthApiError("raw auth text", 403, "user_not_found")],
  ])("answers NOT_SIGNED_IN for %s", async (_, userError) => {
    const { client } = fakeSupabase({ ...memberTables(), user: null, userError });

    const result = await buildContext(client, APP_URL);

    expect(result).toEqual({ ok: false, error: NOT_SIGNED_IN });
    expect(JSON.stringify(result)).not.toContain("raw auth text");
  });

  it("answers with the outage message when the auth server can't be reached", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { client } = fakeSupabase({
      ...memberTables(),
      user: null,
      userError: new AuthRetryableFetchError("raw auth text", 0),
    });

    const result = await buildContext(client, APP_URL);
    stderr.mockRestore();

    expect(result).toEqual({
      ok: false,
      error: "Can't reach Dinner & Groceries right now; try again shortly",
    });
  });

  it("logs a mid-run outage by class and status, never its text", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { client } = fakeSupabase({
      ...memberTables(),
      user: null,
      userError: new AuthRetryableFetchError("raw auth text ?apikey=SECRET", 502),
    });

    await buildContext(client, APP_URL);

    const logged = stderr.mock.calls.map((call) => String(call[0])).join("");
    stderr.mockRestore();
    expect(logged).toBe(
      "[dinner-and-groceries-mcp] Couldn't verify the assistant's session: AuthRetryableFetchError status=502\n",
    );
  });

  it("answers READ_FAILED, not NOT_A_MEMBER, when a membership read errors", async () => {
    const { client } = fakeSupabase({
      rpc: { current_household_id: { error: RAW_ERROR } },
      tables: { members: { data: [{ id: "m1" }] } },
    });

    const result = await buildContext(client, APP_URL);

    expect(result).toEqual({ ok: false, error: READ_FAILED });
    expectNoRawText(result);
  });

  it("asks the auth server once, so a later blip can't read as NOT_A_MEMBER", async () => {
    const { client } = fakeSupabase(memberTables());
    // The first answer is the verified user; any later one is an outage.
    const getUser = vi
      .fn()
      .mockResolvedValueOnce({ data: { user: { id: "user-1" } }, error: null })
      .mockResolvedValue({
        data: { user: null },
        error: new AuthRetryableFetchError("raw auth text", 0),
      });
    (client.auth as unknown as { getUser: typeof getUser }).getUser = getUser;

    const result = await buildContext(client, APP_URL);

    expect(result.ok).toBe(true);
    expect(getUser).toHaveBeenCalledTimes(1);
  });

  it("answers READ_FAILED when the client throws a raw error", async () => {
    const { client } = fakeSupabase({ throws: new Error(RAW_ERROR.message) });

    const result = await buildContext(client, APP_URL);

    expect(result).toEqual({ ok: false, error: READ_FAILED });
    expectNoRawText(result);
  });
});

describe("toolErrorMessage", () => {
  it("passes a SetupRequiredError's own message through", () => {
    const message = "Run the setup command first: see docs/runbooks/mcp-companion.md";

    expect(toolErrorMessage(new SetupRequiredError(message))).toBe(message);
  });

  it("passes a ServiceUnavailableError's own message through", () => {
    const message = "Can't reach Dinner & Groceries right now; try again shortly";

    expect(toolErrorMessage(new ServiceUnavailableError(message))).toBe(message);
  });

  it.each([
    ["an Error", new Error(RAW_ERROR.message)],
    ["a PostgREST error object", RAW_ERROR],
    ["a string", RAW_ERROR.message],
    ["undefined", undefined],
  ])("maps %s to the generic message", (_, error) => {
    expect(toolErrorMessage(error)).toBe(READ_FAILED);
  });

  it("uses the fallback it is given for anything else", () => {
    expect(toolErrorMessage(new Error(RAW_ERROR.message), WRITE_FAILED)).toBe(WRITE_FAILED);
    expect(toolErrorMessage(new SetupRequiredError("Run setup"), WRITE_FAILED)).toBe("Run setup");
  });

  it("has write copy that says saving, not reading", () => {
    expect(WRITE_FAILED).toBe("Something went wrong saving to the app. Try again.");
  });
});

describe("defineTool", () => {
  it("turns a handler's throw into the generic message", async () => {
    const tool = defineTool({
      name: "boom",
      description: "Throws.",
      inputSchema: { n: z.number() },
      handler: async () => {
        throw new Error(RAW_ERROR.message);
      },
    });
    const { client } = fakeSupabase();
    const ctx = {
      supabase: client,
      actor: { householdId: "h1", memberId: "m1", weekStartDay: 1 },
      appUrl: APP_URL,
    };

    const result = await tool.handler(ctx, { n: 1 });

    expect(result).toEqual({ ok: false, error: READ_FAILED });
    expectNoRawText(result);
  });

  it("turns a write tool's throw into the write message", async () => {
    const tool = defineTool(
      {
        name: "boom",
        description: "Throws.",
        inputSchema: {},
        handler: async () => {
          throw new Error(RAW_ERROR.message);
        },
      },
      WRITE_FAILED,
    );
    const { client } = fakeSupabase();
    const ctx = {
      supabase: client,
      actor: { householdId: "h1", memberId: "m1", weekStartDay: 1 },
      appUrl: APP_URL,
    };

    const result = await tool.handler(ctx, {});

    expect(result).toEqual({ ok: false, error: WRITE_FAILED });
    expectNoRawText(result);
  });
});
