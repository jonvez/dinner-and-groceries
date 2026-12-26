// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { DbClient } from "../client";

import { BAD_DATE, NOT_FOUND_RECIPE, WRITE_FAILED } from "./context";
import { RAW_ERROR, callsTo, fakeSupabase } from "./test-fakes";
import type { FakeCall, FakeOptions } from "./test-fakes";
import { KEEP_TEXT_ERROR, NO_CHIPS_WARNING, WRITE_TOOLS } from "./write-tools";

const APP_URL = "https://app.example.test";
const DISH_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const NEW_DISH_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const ACTOR = { householdId: "h1", memberId: "m-assistant", weekStartDay: 1 };

function tool(name: string) {
  const found = WRITE_TOOLS.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

function ctxFor(client: DbClient) {
  return { supabase: client, actor: ACTOR, appUrl: APP_URL };
}

/** Parses `input` with the tool's schema, as the SDK does, then runs it. */
async function run(name: string, client: DbClient, input: unknown = {}) {
  const def = tool(name);
  const parsed = z.object(def.inputSchema).parse(input);
  return def.handler(ctxFor(client), parsed);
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

function writesIn(calls: FakeCall[]) {
  return calls.filter((call) =>
    ["insert", "upsert", "update", "delete", "rpc"].includes(call.method),
  );
}

/** The `p_recipe` payload of the one save_recipe call. */
function savedRecipe(calls: FakeCall[]) {
  const saves = callsTo(calls, "rpc:save_recipe");
  expect(saves).toHaveLength(1);
  return (saves[0].args[0] as { p_recipe: Record<string, unknown> }).p_recipe;
}

function eventsIn(calls: FakeCall[]) {
  return callsTo(calls, "events", "insert").map((call) => call.args[0]);
}

/** Wednesday 2 Dec 2026, midday UTC: the week starting Monday 30 Nov. */
function atWednesday() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-02T12:00:00Z"));
}

afterEach(() => vi.useRealTimers());

describe("WRITE_TOOLS", () => {
  it("are the three write tools, each described", () => {
    expect(WRITE_TOOLS.map((def) => def.name)).toEqual([
      "save_recipe",
      "propose_dish",
      "add_grocery_item",
    ]);
    for (const def of WRITE_TOOLS) expect(def.description.length).toBeGreaterThan(20);
  });
});

describe("save_recipe", () => {
  const text = {
    title: "Soup",
    ingredients_text: "2 carrots\n1 onion",
    method_text: "1. Chop [[2 carrots]] and [[1 onion]].\n2. Simmer.",
  };

  /** A stored dish with every field set, for the update tests. */
  const storedTables = (): FakeOptions["tables"] => ({
    dishes: {
      data: [
        {
          id: DISH_ID,
          title: "Old soup",
          image_url: "https://img.test/soup.jpg",
          source_url: "https://recipes.test/soup",
          prep_minutes: 10,
          cook_minutes: 40,
          total_minutes: 50,
          servings: "4 bowls",
        },
      ],
    },
    ingredients: { data: [{ raw_text: "1 leek", section: null }] },
    dish_phases: { data: [] },
    dish_steps: { data: [] },
  });

  describe("create", () => {
    it("saves through save_recipe and returns the new id and URL", async () => {
      const { client, calls } = fakeSupabase({ rpc: { save_recipe: { data: NEW_DISH_ID } } });

      const result = await run("save_recipe", client, {
        ...text,
        servings: "4",
        prep_minutes: 5,
        cook_minutes: 20,
        total_minutes: 25,
        tags: ["winter"],
      });

      expect(result).toEqual({
        ok: true,
        data: { id: NEW_DISH_ID, url: `${APP_URL}/recipes/${NEW_DISH_ID}` },
      });
      expect(savedRecipe(calls)).toMatchObject({
        id: null,
        title: "Soup",
        source_url: null,
        image_url: null,
        prep_minutes: 5,
        cook_minutes: 20,
        total_minutes: 25,
        servings: "4",
        tags: ["winter"],
        ingredients: [
          expect.objectContaining({ raw_text: "2 carrots" }),
          expect.objectContaining({ raw_text: "1 onion" }),
        ],
      });
      // A create reads nothing first.
      expect(callsTo(calls, "dishes")).toEqual([]);
    });

    it("emits one recipe_ingested, as the assistant, for a safe source URL", async () => {
      const { client, calls } = fakeSupabase({ rpc: { save_recipe: { data: NEW_DISH_ID } } });

      const result = await run("save_recipe", client, {
        ...text,
        source_url: "https://x.test/r",
      });

      expect(result.ok).toBe(true);
      expect(savedRecipe(calls).source_url).toBe("https://x.test/r");
      expect(eventsIn(calls)).toEqual([
        {
          household_id: "h1",
          member_id: "m-assistant",
          event_type: "recipe_ingested",
          payload: { dishId: NEW_DISH_ID },
        },
      ]);
    });

    it("emits nothing, and stores no source, for an unsafe source URL", async () => {
      const { client, calls } = fakeSupabase({ rpc: { save_recipe: { data: NEW_DISH_ID } } });

      const result = await run("save_recipe", client, {
        ...text,
        source_url: "javascript:alert(1)",
      });

      expect(result.ok).toBe(true);
      expect(savedRecipe(calls).source_url).toBeNull();
      expect(eventsIn(calls)).toEqual([]);
    });

    it("emits nothing for a recipe with no source URL", async () => {
      const { client, calls } = fakeSupabase({ rpc: { save_recipe: { data: NEW_DISH_ID } } });

      await run("save_recipe", client, text);

      expect(eventsIn(calls)).toEqual([]);
    });

    it("still succeeds when the event can't be recorded", async () => {
      const { client } = fakeSupabase({
        rpc: { save_recipe: { data: NEW_DISH_ID } },
        tables: { events: { error: RAW_ERROR } },
      });

      const result = await run("save_recipe", client, { ...text, source_url: "https://x.test/r" });

      expect(result).toEqual({
        ok: true,
        data: { id: NEW_DISH_ID, url: `${APP_URL}/recipes/${NEW_DISH_ID}` },
      });
    });
  });

  describe("update", () => {
    it("keeps every stored field the input leaves out", async () => {
      const { client, calls } = fakeSupabase({
        tables: storedTables(),
        rpc: { save_recipe: { data: DISH_ID } },
      });

      const result = await run("save_recipe", client, { id: DISH_ID, ...text });

      expect(result).toEqual({
        ok: true,
        data: { id: DISH_ID, url: `${APP_URL}/recipes/${DISH_ID}` },
      });
      const recipe = savedRecipe(calls);
      expect(recipe).toMatchObject({
        id: DISH_ID,
        title: "Soup",
        image_url: "https://img.test/soup.jpg",
        source_url: "https://recipes.test/soup",
        prep_minutes: 10,
        cook_minutes: 40,
        total_minutes: 50,
        servings: "4 bowls",
      });
      // Tags omitted from the payload = save_recipe leaves them as they are.
      expect(recipe).not.toHaveProperty("tags");
      // The text given replaces the ingredients and method.
      expect(recipe.ingredients).toEqual([
        expect.objectContaining({ raw_text: "2 carrots" }),
        expect.objectContaining({ raw_text: "1 onion" }),
      ]);
    });

    it("uses the fields the input does give", async () => {
      const { client, calls } = fakeSupabase({
        tables: storedTables(),
        rpc: { save_recipe: { data: DISH_ID } },
      });

      await run("save_recipe", client, {
        id: DISH_ID,
        ...text,
        servings: "6",
        source_url: "https://other.test/soup",
        prep_minutes: 0,
        cook_minutes: 30,
        total_minutes: 30,
        tags: ["quick", "veg"],
      });

      expect(savedRecipe(calls)).toMatchObject({
        image_url: "https://img.test/soup.jpg",
        source_url: "https://other.test/soup",
        servings: "6",
        prep_minutes: 0,
        cook_minutes: 30,
        total_minutes: 30,
        tags: ["quick", "veg"],
      });
    });

    it.each(["", "   \n "])(
      "refuses blank ingredients_text (%j) over stored ingredients, and writes nothing",
      async (blank) => {
        const { client, calls } = fakeSupabase({
          tables: storedTables(),
          rpc: { save_recipe: { data: DISH_ID } },
        });

        const result = await run("save_recipe", client, {
          id: DISH_ID,
          ...text,
          ingredients_text: blank,
        });

        expect(result).toEqual({ ok: false, error: KEEP_TEXT_ERROR });
        expect(callsTo(calls, "rpc:save_recipe")).toEqual([]);
        expect(writesIn(calls)).toEqual([]);
      },
    );

    it.each(["", "  \n "])(
      "refuses blank method_text (%j) over a stored method, and writes nothing",
      async (blank) => {
        const { client, calls } = fakeSupabase({
          tables: {
            ...storedTables(),
            dish_phases: { data: [{ id: "p1", title: "", intro: [] }] },
            dish_steps: {
              data: [{ id: "s1", phase_id: "p1", position: 0, body: "Chop.", notes: [] }],
            },
          },
          rpc: { save_recipe: { data: DISH_ID } },
        });

        const result = await run("save_recipe", client, {
          id: DISH_ID,
          ...text,
          method_text: blank,
        });

        expect(result).toEqual({ ok: false, error: KEEP_TEXT_ERROR });
        expect(callsTo(calls, "rpc:save_recipe")).toEqual([]);
        expect(writesIn(calls)).toEqual([]);
      },
    );

    it.each(["## Produce", "## Produce\n\n## Dairy\n"])(
      "refuses ingredients_text (%j) that parses to no ingredients over stored ones, and writes nothing",
      async (headersOnly) => {
        const { client, calls } = fakeSupabase({
          tables: storedTables(),
          rpc: { save_recipe: { data: DISH_ID } },
        });

        const result = await run("save_recipe", client, {
          id: DISH_ID,
          ...text,
          ingredients_text: headersOnly,
        });

        expect(result).toEqual({ ok: false, error: KEEP_TEXT_ERROR });
        expect(callsTo(calls, "rpc:save_recipe")).toEqual([]);
        expect(writesIn(calls)).toEqual([]);
      },
    );

    const storedWithSteps = (): FakeOptions["tables"] => ({
      ...storedTables(),
      dish_phases: { data: [{ id: "p1", title: "", intro: [] }] },
      dish_steps: {
        data: [{ id: "s1", phase_id: "p1", position: 0, body: "Chop.", notes: [] }],
      },
    });

    it.each(["## Phase", "Just stir it until done.", "- a note\n## Later"])(
      "refuses method_text (%j) that parses to no steps over stored steps, and writes nothing",
      async (noSteps) => {
        const { client, calls } = fakeSupabase({
          tables: storedWithSteps(),
          rpc: { save_recipe: { data: DISH_ID } },
        });

        const result = await run("save_recipe", client, {
          id: DISH_ID,
          ...text,
          method_text: noSteps,
        });

        expect(result).toEqual({ ok: false, error: KEEP_TEXT_ERROR });
        expect(callsTo(calls, "rpc:save_recipe")).toEqual([]);
        expect(writesIn(calls)).toEqual([]);
      },
    );

    it.each(["", "   \n", "## Phase"])(
      "refuses method_text (%j) that parses to nothing over an intro-only stored method, and writes nothing",
      async (empty) => {
        const { client, calls } = fakeSupabase({
          tables: {
            ...storedTables(),
            dish_phases: { data: [{ id: "p1", title: "", intro: ["Stir it."] }] },
            dish_steps: { data: [] },
          },
          rpc: { save_recipe: { data: DISH_ID } },
        });

        const result = await run("save_recipe", client, {
          id: DISH_ID,
          ...text,
          method_text: empty,
        });

        expect(result).toEqual({ ok: false, error: KEEP_TEXT_ERROR });
        expect(callsTo(calls, "rpc:save_recipe")).toEqual([]);
        expect(writesIn(calls)).toEqual([]);
      },
    );

    it("allows prose over a stored method that has intro text but no steps", async () => {
      // Reachable: a save of prose alone stores a phase with intro and no steps.
      const { client, calls } = fakeSupabase({
        tables: {
          ...storedTables(),
          dish_phases: { data: [{ id: "p1", title: "", intro: ["Stir it."] }] },
          dish_steps: { data: [] },
        },
        rpc: { save_recipe: { data: DISH_ID } },
      });

      const result = await run("save_recipe", client, {
        id: DISH_ID,
        ...text,
        method_text: "Stir it well.",
      });

      expect(result.ok).toBe(true);
      expect(callsTo(calls, "rpc:save_recipe")).toHaveLength(1);
    });

    it("saves a retitle that sends get_recipe's own text back, leaving the rest as stored", async () => {
      const { client, calls } = fakeSupabase({
        tables: {
          ...storedTables(),
          dish_phases: { data: [{ id: "p1", title: "", intro: [] }] },
          dish_steps: {
            data: [{ id: "s1", phase_id: "p1", position: 0, body: "Chop.", notes: [] }],
          },
        },
        rpc: { save_recipe: { data: DISH_ID } },
      });

      const result = await run("save_recipe", client, {
        id: DISH_ID,
        title: "Better soup",
        ingredients_text: "1 leek",
        method_text: "1. Chop.",
      });

      expect(result.ok).toBe(true);
      expect(savedRecipe(calls)).toMatchObject({
        title: "Better soup",
        servings: "4 bowls",
        ingredients: [expect.objectContaining({ raw_text: "1 leek" })],
      });
    });

    it("allows blank text when the stored recipe has none of that kind", async () => {
      const { client, calls } = fakeSupabase({
        tables: { ...storedTables(), ingredients: { data: [] } },
        rpc: { save_recipe: { data: DISH_ID } },
      });

      const result = await run("save_recipe", client, {
        id: DISH_ID,
        ...text,
        ingredients_text: "",
        method_text: "",
      });

      expect(result.ok).toBe(true);
      expect(callsTo(calls, "rpc:save_recipe")).toHaveLength(1);
    });

    it.each(["javascript:alert(1)", "not a url"])(
      "keeps the stored source_url when the input one (%j) is unusable",
      async (bad) => {
        const { client, calls } = fakeSupabase({
          tables: storedTables(),
          rpc: { save_recipe: { data: DISH_ID } },
        });

        await run("save_recipe", client, { id: DISH_ID, ...text, source_url: bad });

        expect(savedRecipe(calls).source_url).toBe("https://recipes.test/soup");
      },
    );

    it("emits no event, even with a source URL", async () => {
      const { client, calls } = fakeSupabase({
        tables: storedTables(),
        rpc: { save_recipe: { data: DISH_ID } },
      });

      await run("save_recipe", client, {
        id: DISH_ID,
        ...text,
        source_url: "https://x.test/r",
      });

      expect(eventsIn(calls)).toEqual([]);
    });

    it("answers the friendly not-found, and writes nothing, for an id from another household", async () => {
      // RLS hides another household's dish: the read finds no row.
      const { client, calls } = fakeSupabase({
        tables: { ...storedTables(), dishes: { data: [] } },
        rpc: { save_recipe: { data: DISH_ID } },
      });

      const result = await run("save_recipe", client, { id: DISH_ID, ...text });

      expect(result).toEqual({ ok: false, error: NOT_FOUND_RECIPE });
      expect(callsTo(calls, "rpc:save_recipe")).toEqual([]);
      expect(writesIn(calls)).toEqual([]);
    });

    it.each(["dishes", "ingredients", "dish_phases", "dish_steps"])(
      "fails, and writes nothing, when the %s read errors",
      async (table) => {
        const { client, calls } = fakeSupabase({
          tables: { ...storedTables(), [table]: { error: RAW_ERROR } },
          rpc: { save_recipe: { data: DISH_ID } },
        });

        const result = await run("save_recipe", client, { id: DISH_ID, ...text });

        expect(result).toEqual({ ok: false, error: WRITE_FAILED });
        expect(callsTo(calls, "rpc:save_recipe")).toEqual([]);
        expectNoRawText(result);
      },
    );

    it("answers the friendly not-found, never the P0002 text, if the dish goes mid-save", async () => {
      const { client, calls } = fakeSupabase({
        tables: storedTables(),
        rpc: {
          save_recipe: {
            error: { code: "P0002", message: "save_recipe: recipe not found", details: null },
          },
        },
      });

      const result = await run("save_recipe", client, { id: DISH_ID, ...text });

      expect(result).toEqual({ ok: false, error: NOT_FOUND_RECIPE });
      expect(JSON.stringify(result)).not.toContain("save_recipe:");
      expect(eventsIn(calls)).toEqual([]);
    });
  });

  it("answers the generic write error, never the raw text, when the save fails", async () => {
    const { client, calls } = fakeSupabase({ rpc: { save_recipe: { error: RAW_ERROR } } });

    const result = await run("save_recipe", client, { ...text, source_url: "https://x.test/r" });

    expect(result).toEqual({ ok: false, error: WRITE_FAILED });
    expectNoRawText(result);
    expect(eventsIn(calls)).toEqual([]);
  });

  it("passes the app's own validation copy through", async () => {
    const { client, calls } = fakeSupabase({ rpc: { save_recipe: { data: NEW_DISH_ID } } });

    const result = await run("save_recipe", client, { ...text, title: "   " });

    expect(result).toEqual({ ok: false, error: "Give the recipe a title." });
    expect(callsTo(calls, "rpc:save_recipe")).toEqual([]);
  });

  describe("ingredient chips", () => {
    /** The shared `text`, with every chip taken out of its method. */
    const unchipped = { ...text, method_text: "1. Chop.\n2. Simmer." };

    it("documents the [[...]] chip syntax, with an example, in the tool and its method_text field", () => {
      const def = tool("save_recipe");
      expect(def.description).toMatch(/\[\[[^\]]+\]\]/);
      const methodField = def.inputSchema.method_text as z.ZodType;
      expect(methodField.description ?? "").toMatch(/\[\[[^\]]+\]\]/);
    });

    it("saves a recipe whose steps have no chips, and warns that they show no amounts", async () => {
      const { client, calls } = fakeSupabase({ rpc: { save_recipe: { data: NEW_DISH_ID } } });

      const result = await run("save_recipe", client, unchipped);

      expect(result).toEqual({
        ok: true,
        data: {
          id: NEW_DISH_ID,
          url: `${APP_URL}/recipes/${NEW_DISH_ID}`,
          warnings: [NO_CHIPS_WARNING],
        },
      });
      // The warning shows the assistant the syntax to use.
      expect(NO_CHIPS_WARNING).toMatch(/\[\[[^\]]+\]\]/);
      savedRecipe(calls);
    });

    it("gives no warning when the steps have chips", async () => {
      const { client } = fakeSupabase({ rpc: { save_recipe: { data: NEW_DISH_ID } } });

      const result = await run("save_recipe", client, text);

      expect(result).toEqual({
        ok: true,
        data: { id: NEW_DISH_ID, url: `${APP_URL}/recipes/${NEW_DISH_ID}` },
      });
    });

    it("counts a chip in a step's note", async () => {
      const { client } = fakeSupabase({ rpc: { save_recipe: { data: NEW_DISH_ID } } });

      const result = await run("save_recipe", client, {
        ...unchipped,
        method_text: "1. Chop the vegetables.\n- That's [[2 carrots]] and [[1 onion]].",
      });

      expect(result).toEqual({
        ok: true,
        data: { id: NEW_DISH_ID, url: `${APP_URL}/recipes/${NEW_DISH_ID}` },
      });
    });

    it("gives no warning for a recipe with no ingredients", async () => {
      const { client } = fakeSupabase({ rpc: { save_recipe: { data: NEW_DISH_ID } } });

      const result = await run("save_recipe", client, { ...unchipped, ingredients_text: "" });

      expect(result).toEqual({
        ok: true,
        data: { id: NEW_DISH_ID, url: `${APP_URL}/recipes/${NEW_DISH_ID}` },
      });
    });

    it("warns on an update too", async () => {
      const { client } = fakeSupabase({
        tables: storedTables(),
        rpc: { save_recipe: { data: DISH_ID } },
      });

      const result = await run("save_recipe", client, { ...unchipped, id: DISH_ID });

      expect(result).toEqual({
        ok: true,
        data: { id: DISH_ID, url: `${APP_URL}/recipes/${DISH_ID}`, warnings: [NO_CHIPS_WARNING] },
      });
    });

    it("gives no warning when the save fails", async () => {
      const { client } = fakeSupabase({ rpc: { save_recipe: { error: RAW_ERROR } } });

      const result = await run("save_recipe", client, unchipped);

      expect(result).toEqual({ ok: false, error: WRITE_FAILED });
    });
  });

  it("validates its input", () => {
    expect(rejects("save_recipe", text)).toBe(false);
    expect(rejects("save_recipe", { ...text, id: "d1" })).toBe(true);
    expect(rejects("save_recipe", { ...text, title: "" })).toBe(true);
    expect(rejects("save_recipe", { ...text, title: "x".repeat(201) })).toBe(true);
    expect(rejects("save_recipe", { ...text, title: "x".repeat(200) })).toBe(false);
    expect(rejects("save_recipe", { ...text, ingredients_text: undefined })).toBe(true);
    expect(rejects("save_recipe", { ...text, method_text: undefined })).toBe(true);
    expect(rejects("save_recipe", { ...text, servings: "x".repeat(101) })).toBe(true);
    expect(rejects("save_recipe", { ...text, prep_minutes: -1 })).toBe(true);
    expect(rejects("save_recipe", { ...text, cook_minutes: 1441 })).toBe(true);
    expect(rejects("save_recipe", { ...text, total_minutes: 2.5 })).toBe(true);
    expect(rejects("save_recipe", { ...text, total_minutes: 1440 })).toBe(false);
    expect(rejects("save_recipe", { ...text, tags: "winter" })).toBe(true);
  });
});

describe("propose_dish", () => {
  const proposeTables = (): FakeOptions["tables"] => ({
    dishes: { data: [{ id: DISH_ID }] },
    households: { data: [{ timezone: "UTC", week_start_day: 1 }] },
    weeks: { data: [{ id: "w1" }] },
    proposals: { data: [{ id: "p1" }] },
  });

  it("proposes as the assistant, even when the input names someone else", async () => {
    atWednesday();
    const { client, calls } = fakeSupabase({ tables: proposeTables() });

    const result = await run("propose_dish", client, {
      dish_id: DISH_ID,
      note: "Cold night",
      proposed_by: "m-someone-else",
    });

    expect(result).toEqual({
      ok: true,
      data: { proposalId: "p1", url: `${APP_URL}/board?week=2026-11-30` },
    });
    const inserts = callsTo(calls, "proposals", "insert");
    expect(inserts).toHaveLength(1);
    expect(inserts[0].args[0]).toEqual({
      household_id: "h1",
      week_id: "w1",
      dish_id: DISH_ID,
      proposed_by: "m-assistant",
      note: "Cold night",
    });
  });

  it("emits one proposal_created, as the assistant", async () => {
    atWednesday();
    const { client, calls } = fakeSupabase({ tables: proposeTables() });

    await run("propose_dish", client, { dish_id: DISH_ID });

    expect(eventsIn(calls)).toEqual([
      {
        household_id: "h1",
        member_id: "m-assistant",
        event_type: "proposal_created",
        payload: { proposalId: "p1", dishId: DISH_ID, weekId: "w1" },
      },
    ]);
  });

  it("opens this week by default", async () => {
    atWednesday();
    const { client, calls } = fakeSupabase({ tables: proposeTables() });

    await run("propose_dish", client, { dish_id: DISH_ID });

    expect(callsTo(calls, "weeks", "upsert")[0].args[0]).toEqual({
      household_id: "h1",
      start_date: "2026-11-30",
    });
  });

  it("opens the week containing a given date, creating it if need be", async () => {
    const { client, calls } = fakeSupabase({ tables: proposeTables() });

    const result = await run("propose_dish", client, {
      dish_id: DISH_ID,
      week_start: "2026-12-10",
    });

    expect(callsTo(calls, "weeks", "upsert")[0].args[0]).toEqual({
      household_id: "h1",
      start_date: "2026-12-07",
    });
    expect(result).toEqual({
      ok: true,
      data: { proposalId: "p1", url: `${APP_URL}/board?week=2026-12-07` },
    });
  });

  it("answers the friendly not-found, and writes nothing, for a dish from another household", async () => {
    const { client, calls } = fakeSupabase({
      tables: { ...proposeTables(), dishes: { data: [] } },
    });

    const result = await run("propose_dish", client, { dish_id: DISH_ID });

    expect(result).toEqual({ ok: false, error: NOT_FOUND_RECIPE });
    expect(writesIn(calls)).toEqual([]);
  });

  it("checks the dish within the assistant's own household", async () => {
    const { client, calls } = fakeSupabase({ tables: proposeTables() });

    await run("propose_dish", client, { dish_id: DISH_ID });

    expect(callsTo(calls, "dishes", "eq").map((call) => call.args)).toEqual([
      ["id", DISH_ID],
      ["household_id", "h1"],
    ]);
  });

  it("fails, and writes nothing, when the dish check errors", async () => {
    const { client, calls } = fakeSupabase({
      tables: { ...proposeTables(), dishes: { error: RAW_ERROR } },
    });

    const result = await run("propose_dish", client, { dish_id: DISH_ID });

    expect(result).toEqual({ ok: false, error: WRITE_FAILED });
    expect(writesIn(calls)).toEqual([]);
    expectNoRawText(result);
  });

  it.each([
    ["the week can't be opened", "weeks"],
    ["the proposal insert is refused", "proposals"],
  ])("answers the generic write error, with no event, when %s", async (_, table) => {
    const { client, calls } = fakeSupabase({
      tables: { ...proposeTables(), [table]: { error: RAW_ERROR } },
    });

    const result = await run("propose_dish", client, { dish_id: DISH_ID });

    expect(result).toEqual({ ok: false, error: WRITE_FAILED });
    expectNoRawText(result);
    expect(eventsIn(calls)).toEqual([]);
  });

  it("still succeeds when the event can't be recorded", async () => {
    const { client } = fakeSupabase({
      tables: { ...proposeTables(), events: { error: RAW_ERROR } },
    });

    const result = await run("propose_dish", client, {
      dish_id: DISH_ID,
      week_start: "2026-12-10",
    });

    expect(result.ok).toBe(true);
  });

  it("refuses an impossible date, and writes nothing, even without the schema", async () => {
    const { client, calls } = fakeSupabase({ tables: proposeTables() });

    const result = await tool("propose_dish").handler(ctxFor(client), {
      dish_id: DISH_ID,
      week_start: "2026-02-30",
    });

    expect(result).toEqual({ ok: false, error: BAD_DATE });
    expect(writesIn(calls)).toEqual([]);
  });

  it("validates its input", () => {
    expect(rejects("propose_dish", { dish_id: DISH_ID })).toBe(false);
    expect(rejects("propose_dish", { dish_id: "d1" })).toBe(true);
    expect(rejects("propose_dish", {})).toBe(true);
    expect(rejects("propose_dish", { dish_id: DISH_ID, week_start: "next week" })).toBe(true);
    expect(rejects("propose_dish", { dish_id: DISH_ID, week_start: "2026-02-30" })).toBe(true);
    expect(rejects("propose_dish", { dish_id: DISH_ID, note: "x".repeat(501) })).toBe(true);
    expect(rejects("propose_dish", { dish_id: DISH_ID, note: "x".repeat(500) })).toBe(false);
  });
});

describe("add_grocery_item", () => {
  const groceryTables = (): FakeOptions["tables"] => ({
    households: { data: [{ timezone: "UTC", week_start_day: 1 }] },
    weeks: { data: [{ id: "w1" }] },
    catalog_items: { data: [] },
    grocery_items: { data: null },
  });

  it("adds the item to this week's list and returns the list URL", async () => {
    atWednesday();
    const { client, calls } = fakeSupabase({ tables: groceryTables() });

    const result = await run("add_grocery_item", client, {
      name: " Eggs ",
      quantity: 12,
      unit: "each",
    });

    expect(result).toEqual({ ok: true, data: { name: "Eggs", url: `${APP_URL}/grocery` } });
    expect(callsTo(calls, "weeks", "upsert")[0].args[0]).toEqual({
      household_id: "h1",
      start_date: "2026-11-30",
    });
    expect(callsTo(calls, "grocery_items", "insert")[0].args[0]).toMatchObject({
      household_id: "h1",
      week_id: "w1",
      name: "Eggs",
      quantity: 12,
      unit: "each",
      ingredient_id: null,
      catalog_item_id: null,
    });
  });

  it("adds an item with no quantity or unit as just a name", async () => {
    const { client, calls } = fakeSupabase({ tables: groceryTables() });

    await run("add_grocery_item", client, { name: "Milk", week_start: "2026-12-10" });

    expect(callsTo(calls, "weeks", "upsert")[0].args[0]).toEqual({
      household_id: "h1",
      start_date: "2026-12-07",
    });
    expect(callsTo(calls, "grocery_items", "insert")[0].args[0]).toMatchObject({
      name: "Milk",
      quantity: null,
      unit: null,
    });
  });

  it("emits no event, as the app's own add doesn't", async () => {
    const { client, calls } = fakeSupabase({ tables: groceryTables() });

    await run("add_grocery_item", client, { name: "Milk" });

    expect(callsTo(calls, "events")).toEqual([]);
  });

  it("passes the app's blank-name copy through, and inserts nothing", async () => {
    const { client, calls } = fakeSupabase({ tables: groceryTables() });

    const result = await run("add_grocery_item", client, { name: "   " });

    expect(result).toEqual({ ok: false, error: "Give the item a name." });
    expect(callsTo(calls, "grocery_items", "insert")).toEqual([]);
  });

  it.each(["weeks", "grocery_items", "households"])(
    "answers the generic write error when the %s call errors",
    async (table) => {
      const { client } = fakeSupabase({
        tables: { ...groceryTables(), [table]: { error: RAW_ERROR } },
      });

      const result = await run("add_grocery_item", client, { name: "Milk" });

      expect(result).toEqual({ ok: false, error: WRITE_FAILED });
      expectNoRawText(result);
    },
  );

  it("refuses an impossible date, and writes nothing, even without the schema", async () => {
    const { client, calls } = fakeSupabase({ tables: groceryTables() });

    const result = await tool("add_grocery_item").handler(ctxFor(client), {
      name: "Milk",
      week_start: "2026-02-30",
    });

    expect(result).toEqual({ ok: false, error: BAD_DATE });
    expect(writesIn(calls)).toEqual([]);
  });

  it("validates its input", () => {
    expect(rejects("add_grocery_item", { name: "x".repeat(201) })).toBe(true);
    expect(rejects("add_grocery_item", { name: "x".repeat(200) })).toBe(false);
    expect(rejects("add_grocery_item", { name: "" })).toBe(true);
    expect(rejects("add_grocery_item", { name: "Milk", quantity: 0 })).toBe(true);
    expect(rejects("add_grocery_item", { name: "Milk", quantity: -1 })).toBe(true);
    expect(rejects("add_grocery_item", { name: "Milk", quantity: 0.5 })).toBe(false);
    expect(rejects("add_grocery_item", { name: "Milk", unit: "x".repeat(41) })).toBe(true);
    expect(rejects("add_grocery_item", { name: "Milk", unit: "x".repeat(40) })).toBe(false);
    expect(rejects("add_grocery_item", { name: "Milk", week_start: "2026-02-30" })).toBe(true);
  });
});

describe("every write tool", () => {
  const inputs: Record<string, unknown> = {
    save_recipe: {
      id: DISH_ID,
      title: "Soup",
      ingredients_text: "1 leek",
      method_text: "1. Cook.",
    },
    propose_dish: { dish_id: DISH_ID },
    add_grocery_item: { name: "Milk" },
  };

  it.each(Object.keys(inputs))(
    "%s answers the generic write error when every call errors",
    async (name) => {
      const failing = { error: RAW_ERROR };
      const { client } = fakeSupabase({
        tables: Object.fromEntries(
          [
            "dishes",
            "ingredients",
            "dish_phases",
            "dish_steps",
            "households",
            "weeks",
            "proposals",
            "catalog_items",
            "grocery_items",
            "events",
          ].map((table) => [table, failing]),
        ),
        rpc: { save_recipe: failing },
      });

      const result = await run(name, client, inputs[name]);

      expect(result).toEqual({ ok: false, error: WRITE_FAILED });
      expectNoRawText(result);
    },
  );

  it.each(Object.keys(inputs))(
    "%s answers the generic write error when the client throws",
    async (name) => {
      const { client } = fakeSupabase({ throws: new Error(RAW_ERROR.message) });

      const result = await run(name, client, inputs[name]);

      expect(result).toEqual({ ok: false, error: WRITE_FAILED });
      expectNoRawText(result);
    },
  );
});
