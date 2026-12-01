// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { DbClient } from "../client";

import { NOT_FOUND_RECIPE, READ_FAILED } from "./context";
import { READ_TOOLS } from "./read-tools";
import { RAW_ERROR, callsTo, fakeSupabase } from "./test-fakes";
import type { FakeOptions } from "./test-fakes";

const APP_URL = "https://app.example.test";
const DISH_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";

function tool(name: string) {
  const found = READ_TOOLS.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

/** Parses `input` with the tool's schema, as the SDK does, then runs it. */
async function run(name: string, client: DbClient, input: unknown = {}) {
  const def = tool(name);
  const parsed = z.object(def.inputSchema).parse(input);
  return def.handler(
    {
      supabase: client,
      actor: { householdId: "h1", memberId: "m-assistant", weekStartDay: 1 },
      appUrl: APP_URL,
    },
    parsed,
  );
}

function rejects(name: string, input: unknown) {
  return !z.object(tool(name).inputSchema).safeParse(input).success;
}

function expectNoRawText(value: unknown) {
  const text = JSON.stringify(value);
  for (const raw of [RAW_ERROR.message, RAW_ERROR.details, RAW_ERROR.hint, RAW_ERROR.code]) {
    expect(text).not.toContain(raw);
  }
}

afterEach(() => vi.useRealTimers());

describe("READ_TOOLS", () => {
  it("are the four read tools, each described", () => {
    expect(READ_TOOLS.map((def) => def.name)).toEqual([
      "list_recipes",
      "get_recipe",
      "get_week",
      "get_grocery_list",
    ]);
    for (const def of READ_TOOLS) expect(def.description.length).toBeGreaterThan(20);
  });
});

describe("list_recipes", () => {
  const dishes = {
    data: [
      { id: "d2", title: "Newer" },
      { id: "d1", title: "Older" },
    ],
  };

  it("lists recipes newest first, 20 by default", async () => {
    const { client, calls } = fakeSupabase({ tables: { dishes } });

    const result = await run("list_recipes", client);

    expect(result).toEqual({
      ok: true,
      data: {
        recipes: [
          { id: "d2", title: "Newer" },
          { id: "d1", title: "Older" },
        ],
      },
    });
    expect(callsTo(calls, "dishes", "select")[0].args).toEqual(["id, title"]);
    expect(callsTo(calls, "dishes", "order")[0].args).toEqual([
      "created_at",
      { ascending: false },
    ]);
    expect(callsTo(calls, "dishes", "limit")[0].args).toEqual([20]);
    expect(callsTo(calls, "dishes", "ilike")).toEqual([]);
  });

  it("filters by title with %, _ and \\ escaped", async () => {
    const { client, calls } = fakeSupabase({ tables: { dishes } });

    await run("list_recipes", client, { query: "50%_off", limit: 5 });

    expect(callsTo(calls, "dishes", "ilike")[0].args).toEqual(["title", "%50\\%\\_off%"]);
    expect(callsTo(calls, "dishes", "limit")[0].args).toEqual([5]);
  });

  it("escapes a backslash before the characters it escapes", async () => {
    const { client, calls } = fakeSupabase({ tables: { dishes } });

    await run("list_recipes", client, { query: "a\\%b" });

    expect(callsTo(calls, "dishes", "ilike")[0].args).toEqual(["title", "%a\\\\\\%b%"]);
  });

  it("ignores a blank query", async () => {
    const { client, calls } = fakeSupabase({ tables: { dishes } });

    await run("list_recipes", client, { query: "   " });

    expect(callsTo(calls, "dishes", "ilike")).toEqual([]);
  });

  // PostgREST reads `*` in a like pattern as `%`, and it can't be escaped.
  it("drops *, which PostgREST would treat as a wildcard", async () => {
    const { client, calls } = fakeSupabase({ tables: { dishes } });

    await run("list_recipes", client, { query: "a*b" });

    expect(callsTo(calls, "dishes", "ilike")[0].args).toEqual(["title", "%ab%"]);
  });

  it("ignores a query that is only *", async () => {
    const { client, calls } = fakeSupabase({ tables: { dishes } });

    await run("list_recipes", client, { query: " ** " });

    expect(callsTo(calls, "dishes", "ilike")).toEqual([]);
  });

  it("rejects a long query and an out-of-range limit", () => {
    expect(rejects("list_recipes", { query: "x".repeat(101) })).toBe(true);
    expect(rejects("list_recipes", { query: "x".repeat(100) })).toBe(false);
    expect(rejects("list_recipes", { limit: 0 })).toBe(true);
    expect(rejects("list_recipes", { limit: 51 })).toBe(true);
    expect(rejects("list_recipes", { limit: 2.5 })).toBe(true);
  });
});

describe("get_recipe", () => {
  const dish = {
    id: DISH_ID,
    title: "Soup",
    image_url: null,
    source_url: "https://example.test/soup",
    prep_minutes: 10,
    cook_minutes: 20,
    total_minutes: 30,
    servings: "4",
  };

  const recipeTables: FakeOptions["tables"] = {
    dishes: { data: [dish] },
    ingredients: {
      data: [
        { raw_text: "1 onion", section: null },
        { raw_text: "2 cups stock", section: null },
      ],
    },
    dish_phases: { data: [{ id: "p1", title: "", intro: [] }] },
    dish_steps: {
      data: [
        { id: "s1", phase_id: "p1", position: 0, body: "Chop the onion.", notes: [] },
        { id: "s2", phase_id: "p1", position: 1, body: "Simmer.", notes: ["Lid on."] },
      ],
    },
  };

  it("returns the recipe as authoring text with its app URL", async () => {
    const { client } = fakeSupabase({ tables: recipeTables });

    const result = await run("get_recipe", client, { id: DISH_ID });

    expect(result).toEqual({
      ok: true,
      data: {
        id: DISH_ID,
        title: "Soup",
        servings: "4",
        sourceUrl: "https://example.test/soup",
        prepMinutes: 10,
        cookMinutes: 20,
        totalMinutes: 30,
        ingredientsText: "1 onion\n2 cups stock",
        methodText: "1. Chop the onion.\n2. Simmer.\n- Lid on.",
        url: `${APP_URL}/recipes/${DISH_ID}`,
      },
    });
  });

  it("returns empty method text for a recipe with no steps", async () => {
    const { client } = fakeSupabase({
      tables: { ...recipeTables, dish_phases: { data: [] }, dish_steps: { data: [] } },
    });

    const result = await run("get_recipe", client, { id: DISH_ID });

    expect(result.ok && (result.data as { methodText: string }).methodText).toBe("");
  });

  it("answers the friendly not-found for an unknown or other household's id", async () => {
    const { client } = fakeSupabase({ tables: { dishes: { data: [] } } });

    expect(await run("get_recipe", client, { id: DISH_ID })).toEqual({
      ok: false,
      error: NOT_FOUND_RECIPE,
    });
  });

  it.each(["ingredients", "dish_phases", "dish_steps"])(
    "fails instead of returning empty text when the %s read errors",
    async (table) => {
      const { client } = fakeSupabase({
        tables: { ...recipeTables, [table]: { error: RAW_ERROR } },
      });

      const result = await run("get_recipe", client, { id: DISH_ID });

      expect(result).toEqual({ ok: false, error: READ_FAILED });
      expectNoRawText(result);
    },
  );

  it("fails, not 'not found', when the dish read errors", async () => {
    const { client } = fakeSupabase({ tables: { dishes: { error: RAW_ERROR } } });

    expect(await run("get_recipe", client, { id: DISH_ID })).toEqual({
      ok: false,
      error: READ_FAILED,
    });
  });

  it("rejects an id that isn't a uuid", () => {
    expect(rejects("get_recipe", { id: "d1" })).toBe(true);
    expect(rejects("get_recipe", {})).toBe(true);
  });
});

describe("get_week", () => {
  const boardTables = (weeks: unknown[]): FakeOptions["tables"] => ({
    households: { data: [{ timezone: "UTC", week_start_day: 1 }] },
    weeks: { data: weeks },
    proposals: {
      data: [
        {
          id: "p1",
          dish_id: "d1",
          created_at: "2026-11-30T10:00:00Z",
          note: "Cold night",
          dish: { title: "Soup", source_url: null },
          proposer: { display_name: "Jon", role: "owner" },
        },
        {
          id: "p2",
          dish_id: "d2",
          created_at: "2026-11-30T11:00:00Z",
          note: null,
          dish: { title: "Tacos", source_url: null },
          proposer: { display_name: "Claude", role: "assistant" },
        },
      ],
    },
    slots: {
      data: [
        {
          day_of_week: 0,
          meal_type: "dinner",
          slot_dishes: [{ id: "sd2", dish_id: "d2", dish: { title: "Tacos" } }],
        },
        {
          day_of_week: 2,
          meal_type: "dinner",
          slot_dishes: [{ id: "sd1", dish_id: "d1", dish: { title: "Soup" } }],
        },
        {
          day_of_week: 2,
          meal_type: "lunch",
          slot_dishes: [{ id: "sd3", dish_id: "d3", dish: { title: "Salad" } }],
        },
      ],
    },
    members: {
      data: [
        { id: "m1", display_name: "Jon", user_id: "u1", role: "owner" },
        { id: "m2", display_name: "Sam", user_id: "u2", role: "member" },
      ],
    },
    reactions: {
      data: [
        { id: "r1", proposal_id: "p1", member_id: "m1", kind: "love" },
        { id: "r2", proposal_id: "p1", member_id: "m2", kind: "love" },
        { id: "r3", proposal_id: "p1", member_id: "m2", kind: "maybe" },
      ],
    },
    comments: {
      data: [
        { id: "c1", proposal_id: "p1", member_id: "m2", body: "Yes!", created_at: "t1" },
        { id: "c2", proposal_id: "p1", member_id: null, body: "Gone", created_at: "t2" },
      ],
    },
  });

  function atWednesday() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-02T12:00:00Z"));
  }

  it("returns this week's slots and proposals by default", async () => {
    atWednesday();
    const { client, calls } = fakeSupabase({ tables: boardTables([{ id: "w1" }]) });

    const result = await run("get_week", client);

    expect(result).toEqual({
      ok: true,
      data: {
        weekStart: "2026-11-30",
        url: `${APP_URL}/board?week=2026-11-30`,
        slots: [
          { day: "Tue", meal: "lunch", dishId: "d3", title: "Salad" },
          { day: "Tue", meal: "dinner", dishId: "d1", title: "Soup" },
          { day: "Sun", meal: "dinner", dishId: "d2", title: "Tacos" },
        ],
        proposals: [
          {
            id: "p1",
            dishId: "d1",
            title: "Soup",
            note: "Cold night",
            proposer: "Jon",
            proposerIsAssistant: false,
            reactions: { love: 2, maybe: 1 },
            comments: [
              { author: "Sam", body: "Yes!" },
              { author: null, body: "Gone" },
            ],
          },
          {
            id: "p2",
            dishId: "d2",
            title: "Tacos",
            note: null,
            proposer: "Claude",
            proposerIsAssistant: true,
            reactions: {},
            comments: [],
          },
        ],
      },
    });
    expect(callsTo(calls, "weeks", "eq")).toContainEqual({
      table: "weeks",
      method: "eq",
      args: ["start_date", "2026-11-30"],
    });
    expect(callsTo(calls, "proposals", "eq")[0].args).toEqual(["week_id", "w1"]);
  });

  it("uses the household's timezone for the current week", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Monday 04:00 UTC is still Sunday in Los Angeles: last week there.
    vi.setSystemTime(new Date("2026-11-30T04:00:00Z"));
    const tables = boardTables([{ id: "w1" }]);
    const { client } = fakeSupabase({
      tables: {
        ...tables,
        households: { data: [{ timezone: "America/Los_Angeles", week_start_day: 1 }] },
      },
    });

    const result = await run("get_week", client);

    expect(result.ok && (result.data as { weekStart: string }).weekStart).toBe("2026-11-23");
  });

  it("normalizes a given date to its week's start", async () => {
    const { client, calls } = fakeSupabase({ tables: boardTables([{ id: "w1" }]) });

    const result = await run("get_week", client, { week_start: "2026-12-03" });

    expect(result.ok && (result.data as { weekStart: string }).weekStart).toBe("2026-11-30");
    expect(callsTo(calls, "weeks", "eq")).toContainEqual({
      table: "weeks",
      method: "eq",
      args: ["start_date", "2026-11-30"],
    });
  });

  it("returns an empty week, and creates nothing, when no week row exists", async () => {
    atWednesday();
    const { client, calls } = fakeSupabase({ tables: boardTables([]) });

    const result = await run("get_week", client);

    expect(result).toEqual({
      ok: true,
      data: {
        weekStart: "2026-11-30",
        url: `${APP_URL}/board?week=2026-11-30`,
        slots: [],
        proposals: [],
      },
    });
    expect(callsTo(calls, "proposals")).toEqual([]);
  });

  it("never writes", async () => {
    atWednesday();
    const { client, calls } = fakeSupabase({ tables: boardTables([]) });

    await run("get_week", client);

    const writes = calls.filter((call) =>
      ["insert", "upsert", "update", "delete"].includes(call.method),
    );
    expect(writes).toEqual([]);
  });

  it.each(["proposals", "slots", "members", "reactions", "comments", "weeks", "households"])(
    "fails instead of returning a partial week when the %s read errors",
    async (table) => {
      atWednesday();
      const { client } = fakeSupabase({
        tables: { ...boardTables([{ id: "w1" }]), [table]: { error: RAW_ERROR } },
      });

      const result = await run("get_week", client);

      expect(result).toEqual({ ok: false, error: READ_FAILED });
      expectNoRawText(result);
    },
  );

  it("refuses an impossible date even if called without the schema", async () => {
    const { client, calls } = fakeSupabase({ tables: boardTables([{ id: "w1" }]) });

    const result = await tool("get_week").handler(
      {
        supabase: client,
        actor: { householdId: "h1", memberId: "m-assistant", weekStartDay: 1 },
        appUrl: APP_URL,
      },
      { week_start: "2026-02-30" },
    );

    expect(result.ok).toBe(false);
    expect(callsTo(calls, "weeks")).toEqual([]);
  });

  it("rejects a malformed or impossible date", () => {
    expect(rejects("get_week", { week_start: "next week" })).toBe(true);
    expect(rejects("get_week", { week_start: "2026-13-01" })).toBe(true);
    expect(rejects("get_week", { week_start: "2026-02-30" })).toBe(true);
    expect(rejects("get_week", { week_start: "2026-12-03" })).toBe(false);
  });
});

describe("get_grocery_list", () => {
  const item = (id: string, name: string, section_id: string | null, extra = {}) => ({
    id,
    name,
    quantity: null,
    unit: null,
    ingredient_id: null,
    catalog_item_id: null,
    have_it: false,
    checked: false,
    edited: false,
    position: 0,
    created_at: "t",
    section_id,
    ...extra,
  });

  const groceryTables: FakeOptions["tables"] = {
    grocery_items: {
      data: [
        item("i1", "Milk", "dairy", { quantity: 2, unit: "l" }),
        item("i2", "Onions", "produce", { checked: true }),
        item("i3", "Foil", null),
      ],
    },
    grocery_sections: {
      data: [
        { id: "produce", name: "Produce", position: 0 },
        { id: "bakery", name: "Bakery", position: 1 },
        { id: "dairy", name: "Dairy", position: 2 },
        { id: "unsorted", name: "Unsorted", position: 3 },
      ],
    },
    catalog_items: { data: [] },
  };

  it("returns the active list grouped by aisle, in the household's order", async () => {
    const { client } = fakeSupabase({ tables: groceryTables });

    const result = await run("get_grocery_list", client);

    expect(result).toEqual({
      ok: true,
      data: {
        url: `${APP_URL}/grocery`,
        sections: [
          {
            name: "Produce",
            items: [{ name: "Onions", quantity: null, unit: null, checked: true, haveIt: false }],
          },
          {
            name: "Dairy",
            items: [{ name: "Milk", quantity: 2, unit: "l", checked: false, haveIt: false }],
          },
          {
            name: "Unsorted",
            items: [{ name: "Foil", quantity: null, unit: null, checked: false, haveIt: false }],
          },
        ],
      },
    });
  });

  it.each(["grocery_items", "grocery_sections", "catalog_items"])(
    "fails instead of returning a short list when the %s read errors",
    async (table) => {
      const { client } = fakeSupabase({
        tables: { ...groceryTables, [table]: { error: RAW_ERROR } },
      });

      const result = await run("get_grocery_list", client);

      expect(result).toEqual({ ok: false, error: READ_FAILED });
      expectNoRawText(result);
    },
  );
});

describe("every read tool", () => {
  const inputs: Record<string, unknown> = {
    list_recipes: { query: "soup" },
    get_recipe: { id: DISH_ID },
    get_week: { week_start: "2026-12-03" },
    get_grocery_list: {},
  };

  const allFailing = Object.fromEntries(
    [
      "dishes",
      "ingredients",
      "dish_phases",
      "dish_steps",
      "households",
      "weeks",
      "proposals",
      "slots",
      "members",
      "reactions",
      "comments",
      "grocery_items",
      "grocery_sections",
      "catalog_items",
    ].map((table) => [table, { error: RAW_ERROR }]),
  );

  it.each(Object.keys(inputs))("%s never surfaces a raw database error", async (name) => {
    const { client } = fakeSupabase({ tables: allFailing });

    const result = await run(name, client, inputs[name]);

    expect(result).toEqual({ ok: false, error: READ_FAILED });
    expectNoRawText(result);
  });

  it.each(Object.keys(inputs))("%s never surfaces a thrown raw error", async (name) => {
    const { client } = fakeSupabase({ throws: new Error(RAW_ERROR.message) });

    const result = await run(name, client, inputs[name]);

    expect(result).toEqual({ ok: false, error: READ_FAILED });
    expectNoRawText(result);
  });
});
