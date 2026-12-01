// @vitest-environment node
import { describe, expect, it } from "vitest";

import { fakeSupabase } from "./test-fakes";

/**
 * The fake must answer the way PostgREST does wherever a tool's behaviour
 * depends on it, or a test passes on an answer production never gives.
 */
describe("fakeSupabase", () => {
  it("answers single() on zero rows with PostgREST's PGRST116 error", async () => {
    const { client } = fakeSupabase({ tables: { dishes: { data: [] } } });

    const { data, error } = await client.from("dishes").select("id").single();

    expect(data).toBeNull();
    expect(error).toMatchObject({ code: "PGRST116" });
  });

  it("answers maybeSingle() on zero rows with null and no error", async () => {
    const { client } = fakeSupabase({ tables: { dishes: { data: [] } } });

    const { data, error } = await client.from("dishes").select("id").maybeSingle();

    expect(data).toBeNull();
    expect(error).toBeNull();
  });

  it("answers single() with the first row when there is one", async () => {
    const { client } = fakeSupabase({ tables: { dishes: { data: [{ id: "d1" }] } } });

    const { data, error } = await client.from("dishes").select("id").single();

    expect(data).toEqual({ id: "d1" });
    expect(error).toBeNull();
  });

  it("answers single() with the given error, not PGRST116, when one is set", async () => {
    const given = { code: "42501", message: "denied" };
    const { client } = fakeSupabase({ tables: { dishes: { error: given } } });

    const { error } = await client.from("dishes").select("id").single();

    expect(error).toBe(given);
  });
});
