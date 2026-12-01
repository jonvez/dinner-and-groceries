// @vitest-environment node
import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import type { Database } from "@/lib/database.types";

import { checkReads } from "./checked-client";
import { RAW_ERROR, fakeSupabase } from "./test-fakes";

/** A real supabase-js client whose PostgREST replies come from `reply`. */
function realClient(reply: (url: string) => Response) {
  return createClient<Database>("https://project.supabase.test", "anon-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input) => reply(String(input)) },
  });
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("checkReads", () => {
  it("notes a real PostgREST error and still hands the result back", async () => {
    const reads = checkReads(realClient(() => json(400, RAW_ERROR)));

    const { data, error } = await reads.client
      .from("dishes")
      .select("id")
      .eq("id", "d1")
      .maybeSingle();

    expect(data).toBeNull();
    expect(error).not.toBeNull();
    expect(reads.failed()).toBe(true);
  });

  it("stays clean when every real read succeeds", async () => {
    const reads = checkReads(realClient(() => json(200, [{ id: "d1", title: "Soup" }])));

    const { data } = await reads.client.from("dishes").select("id, title").order("title");

    expect(data).toEqual([{ id: "d1", title: "Soup" }]);
    expect(reads.failed()).toBe(false);
  });

  it("notes a failure among reads run together", async () => {
    const reads = checkReads(
      realClient((url) =>
        url.includes("/ingredients") ? json(500, RAW_ERROR) : json(200, []),
      ),
    );

    await Promise.all([
      reads.client.from("dishes").select("id"),
      reads.client.from("ingredients").select("raw_text"),
    ]);

    expect(reads.failed()).toBe(true);
  });

  it("notes a real supabase-js RPC error", async () => {
    const reads = checkReads(
      realClient((url) => (url.includes("/rpc/") ? json(400, RAW_ERROR) : json(200, []))),
    );

    const { data, error } = await reads.client.rpc("current_household_id");

    expect(data).toBeNull();
    expect(error).not.toBeNull();
    expect(reads.failed()).toBe(true);
  });

  it("stays clean when a real supabase-js RPC succeeds", async () => {
    const reads = checkReads(realClient(() => json(200, "h1")));

    const { data } = await reads.client.rpc("current_household_id");

    expect(data).toBe("h1");
    expect(reads.failed()).toBe(false);
  });

  it("notes an RPC error", async () => {
    const { client } = fakeSupabase({ rpc: { current_household_id: { error: RAW_ERROR } } });
    const reads = checkReads(client);

    await reads.client.rpc("current_household_id");

    expect(reads.failed()).toBe(true);
  });

  it("notes a rejected query and passes the rejection on", async () => {
    const reads = checkReads(realClient(() => json(400, RAW_ERROR)));

    const outcome = await reads.client.from("dishes").select("id").throwOnError().then(
      () => "fulfilled",
      () => "rejected",
    );

    expect(outcome).toBe("rejected");
    expect(reads.failed()).toBe(true);
  });

  it("tracks each view on its own", async () => {
    const { client } = fakeSupabase({ tables: { dishes: { error: RAW_ERROR } } });
    const first = checkReads(client);
    const second = checkReads(client);

    await first.client.from("dishes").select("id");

    expect(first.failed()).toBe(true);
    expect(second.failed()).toBe(false);
  });

  it("leaves auth untouched", async () => {
    const { client } = fakeSupabase({ user: null, userError: RAW_ERROR });
    const reads = checkReads(client);

    await reads.client.auth.getUser();

    expect(reads.failed()).toBe(false);
  });
});
