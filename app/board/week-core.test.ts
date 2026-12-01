import { describe, expect, it } from "vitest";

import { loadWeekBoard } from "./week-core";

/**
 * `loadWeekBoard` is the read half of the `/board` page: one week's idea pool,
 * slotted dishes, members, reactions and comments. It is also what the MCP
 * server's `get_week` calls, so it is tested over an INJECTED Supabase-like
 * client — no live DB, no Next.js (same pattern as `list-core`).
 *
 * Household scoping is RLS's job — there is deliberately no household_id filter.
 */

type QueryResult = { data: unknown; error: unknown };

type Filter = { op: string; column: string; value?: unknown };

type Recorded = { table: string; columns: string; filters: Filter[] };

function makeClient(results: Record<string, QueryResult> = {}) {
  const selects: Recorded[] = [];

  const from = (table: string) => ({
    select: (columns: string) => {
      const filters: Filter[] = [];
      const result = results[table] ?? { data: [], error: null };
      const builder = {
        eq(column: string, value: unknown) {
          filters.push({ op: "eq", column, value });
          return builder;
        },
        in(column: string, value: unknown) {
          filters.push({ op: "in", column, value });
          return builder;
        },
        order(column: string, value?: unknown) {
          filters.push({ op: "order", column, value });
          return builder;
        },
        then<T>(resolve: (r: QueryResult) => T) {
          selects.push({ table, columns, filters });
          return Promise.resolve(result).then(resolve);
        },
      };
      return builder;
    },
  });

  const client = { from } as unknown as Parameters<typeof loadWeekBoard>[0];
  return { client, selects };
}

const ok = (data: unknown): QueryResult => ({ data, error: null });

const proposalRow = (o: Record<string, unknown> & { id: string }) => ({
  dish_id: `dish-${o.id}`,
  created_at: "2026-11-30T10:00:00.000Z",
  note: null,
  dish: { title: "Tacos", source_url: null },
  proposer: { display_name: "Jon", role: "owner" },
  ...o,
});

describe("loadWeekBoard", () => {
  it("marks only an assistant member's proposals as proposerIsAssistant", async () => {
    const { client } = makeClient({
      proposals: ok([
        proposalRow({
          id: "p1",
          proposer: { display_name: "Claude", role: "assistant" },
        }),
        proposalRow({ id: "p2" }),
        proposalRow({
          id: "p3",
          proposer: { display_name: "Alex", role: "member" },
        }),
        proposalRow({ id: "p4", proposer: null }),
      ]),
    });

    const { proposals } = await loadWeekBoard(client, "week-1");

    expect(proposals.map((p) => [p.proposerName, p.proposerIsAssistant])).toEqual(
      [
        ["Claude", true],
        ["Jon", false],
        ["Alex", false],
        [null, false],
      ],
    );
  });

  it("maps a proposal row and its joined dish to the pool's view", async () => {
    const { client } = makeClient({
      proposals: ok([
        proposalRow({
          id: "p1",
          note: "extra lime",
          dish: { title: "Soup", source_url: "https://example.com/soup" },
        }),
        proposalRow({ id: "p2", dish: null }),
      ]),
    });

    const { proposals } = await loadWeekBoard(client, "week-1");

    expect(proposals[0]).toEqual({
      id: "p1",
      dishId: "dish-p1",
      createdAt: "2026-11-30T10:00:00.000Z",
      title: "Soup",
      note: "extra lime",
      sourceUrl: "https://example.com/soup",
      proposerName: "Jon",
      proposerIsAssistant: false,
    });
    expect(proposals[1]).toMatchObject({
      title: "Untitled dish",
      sourceUrl: null,
    });
  });

  it("flattens the week's slots into one entry per slotted dish", async () => {
    const { client } = makeClient({
      slots: ok([
        {
          day_of_week: 2,
          meal_type: "dinner",
          slot_dishes: [
            { id: "sd1", dish_id: "d1", dish: { title: "Spaghetti" } },
            { id: "sd2", dish_id: "d2", dish: null },
          ],
        },
        { day_of_week: 3, meal_type: "lunch", slot_dishes: null },
      ]),
    });

    const { slotted } = await loadWeekBoard(client, "week-1");

    expect(slotted).toEqual([
      {
        slotDishId: "sd1",
        dishId: "d1",
        title: "Spaghetti",
        dayOfWeek: 2,
        mealType: "dinner",
      },
      {
        slotDishId: "sd2",
        dishId: "d2",
        title: "Untitled dish",
        dayOfWeek: 2,
        mealType: "dinner",
      },
    ]);
  });

  it("returns every member with their user id and role", async () => {
    const { client } = makeClient({
      members: ok([
        { id: "m1", display_name: "Jon", user_id: "u1", role: "owner" },
        { id: "m2", display_name: "Claude", user_id: "u2", role: "assistant" },
      ]),
    });

    const { members } = await loadWeekBoard(client, "week-1");

    expect(members).toEqual([
      { id: "m1", displayName: "Jon", userId: "u1", role: "owner" },
      { id: "m2", displayName: "Claude", userId: "u2", role: "assistant" },
    ]);
  });

  it("scopes reactions and comments to the week's proposals", async () => {
    const reaction = {
      id: "r1",
      proposal_id: "p1",
      member_id: "m1",
      kind: "👍",
    };
    const comment = {
      id: "c1",
      proposal_id: "p2",
      member_id: "m1",
      body: "yes",
      created_at: "2026-11-30T11:00:00.000Z",
    };
    const { client, selects } = makeClient({
      proposals: ok([proposalRow({ id: "p1" }), proposalRow({ id: "p2" })]),
      reactions: ok([reaction]),
      comments: ok([comment]),
    });

    const board = await loadWeekBoard(client, "week-1");

    expect(board.reactions).toEqual([reaction]);
    expect(board.comments).toEqual([comment]);
    expect(selects).toEqual([
      {
        table: "proposals",
        columns:
          "id, dish_id, created_at, note, dish:dishes(title, source_url), proposer:members(display_name, role)",
        filters: [
          { op: "eq", column: "week_id", value: "week-1" },
          { op: "order", column: "created_at", value: { ascending: true } },
        ],
      },
      {
        table: "slots",
        columns:
          "day_of_week, meal_type, slot_dishes(id, dish_id, dish:dishes(title))",
        filters: [{ op: "eq", column: "week_id", value: "week-1" }],
      },
      {
        table: "members",
        columns: "id, display_name, user_id, role",
        filters: [],
      },
      {
        table: "reactions",
        columns: "id, proposal_id, member_id, kind",
        filters: [{ op: "in", column: "proposal_id", value: ["p1", "p2"] }],
      },
      {
        table: "comments",
        columns: "id, proposal_id, member_id, body, created_at",
        filters: [
          { op: "in", column: "proposal_id", value: ["p1", "p2"] },
          { op: "order", column: "created_at", value: { ascending: true } },
        ],
      },
    ]);
  });

  it("does not query reactions or comments when the pool is empty", async () => {
    const { client, selects } = makeClient();

    const board = await loadWeekBoard(client, "week-1");

    expect(selects.map((s) => s.table)).toEqual([
      "proposals",
      "slots",
      "members",
    ]);
    expect(board.reactions).toEqual([]);
    expect(board.comments).toEqual([]);
  });

  it("degrades failed reads to empty lists without surfacing the error text", async () => {
    const failed: QueryResult = {
      data: null,
      error: { message: 'permission denied for table "proposals"' },
    };
    const { client } = makeClient({
      proposals: failed,
      slots: failed,
      members: failed,
    });

    await expect(loadWeekBoard(client, "week-1")).resolves.toEqual({
      proposals: [],
      slotted: [],
      members: [],
      reactions: [],
      comments: [],
    });
  });
});
