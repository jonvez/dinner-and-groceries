/**
 * The assistant's read tools: recipes, the week's board and the grocery list.
 * Each one runs the same core the app page runs, under the assistant's own
 * session, so RLS scopes every read to its household.
 *
 * The cores turn a failed read into an empty result so a page still renders.
 * These tools run them through `checkReads` and answer with `READ_FAILED`
 * instead: an assistant must not take "the read failed" for "there's nothing
 * there" (and save an empty recipe back over a real one).
 */
import { z } from "zod";

import { loadWeekBoard } from "@/app/board/week-core";
import type { WeekBoard } from "@/app/board/week-core";
import { loadGroceryList } from "@/app/grocery/list-core";
import { groupBySection } from "@/app/grocery/sections-core";
import { loadRecipeDetail } from "@/app/recipes/[id]/detail-core";
import { serializeMethod } from "@/lib/recipes/method-parse";
import { serializeIngredients } from "@/lib/recipes/save-recipe";
import {
  currentWeekStart,
  isValidIsoDate,
  orderedDayOfWeek,
  weekStartForDate,
} from "@/lib/week/boundary";
import { DAY_SHORT_NAMES, MEAL_TYPES } from "@/lib/week/labels";
import { loadWeekSettings } from "@/lib/week/open-week";

import { checkReads } from "./checked-client";
import { NOT_FOUND_RECIPE, READ_FAILED, defineTool, fail } from "./context";
import type { ToolDef } from "./types";

/**
 * Escapes the LIKE wildcards in user text, backslash first (so the escapes
 * added for `%` and `_` aren't themselves escaped).
 */
export function escapeLike(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

const listRecipes = defineTool({
  name: "list_recipes",
  description:
    "List the household's recipes, most recently added first. Optionally filter by words in the title. Returns each recipe's id and title; use get_recipe for the full recipe.",
  inputSchema: {
    query: z.string().max(100).optional().describe("Words to look for in the title."),
    limit: z.number().int().min(1).max(50).default(20).describe("How many to return (1-50)."),
  },
  handler: async (ctx, { query, limit }) => {
    let request = ctx.supabase.from("dishes").select("id, title");
    // PostgREST reads `*` in a like pattern as `%`, and an escaped `\*` turns
    // into a literal `\%`, so it can't be escaped: drop it instead. Nobody
    // searches recipe titles for a literal `*`.
    const words = query?.replace(/\*/g, "").trim();
    if (words) request = request.ilike("title", `%${escapeLike(words)}%`);
    const { data, error } = await request
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error) return fail(READ_FAILED);

    return {
      ok: true,
      data: { recipes: (data ?? []).map((row) => ({ id: row.id, title: row.title })) },
    };
  },
});

const getRecipe = defineTool({
  name: "get_recipe",
  description:
    "Get one recipe by id: its details, its ingredients as text (one per line, '## Section' headers) and its method as text (numbered steps, '## Phase' headers). The text is in the same format save_recipe takes.",
  inputSchema: {
    id: z.uuid().describe("The recipe's id, from list_recipes."),
  },
  handler: async (ctx, { id }) => {
    const reads = checkReads(ctx.supabase);
    const detail = await loadRecipeDetail(reads.client, id);
    // A failed sub-read leaves a list empty: never hand that back as the text.
    if (reads.failed()) return fail(READ_FAILED);
    if (!detail) return fail(NOT_FOUND_RECIPE);

    return {
      ok: true,
      data: {
        id: detail.id,
        title: detail.title,
        servings: detail.servings,
        sourceUrl: detail.sourceUrl,
        prepMinutes: detail.prepMinutes,
        cookMinutes: detail.cookMinutes,
        totalMinutes: detail.totalMinutes,
        ingredientsText: serializeIngredients(detail.ingredientGroups),
        methodText: serializeMethod(detail.method?.phases ?? []),
        url: `${ctx.appUrl}/recipes/${id}`,
      },
    };
  },
});

/** The board's slots in board order: by day from the week's start, then meal. */
function boardSlots(board: WeekBoard, weekStartDay: number) {
  const dayOrder = orderedDayOfWeek(weekStartDay);
  const rank = (slot: WeekBoard["slotted"][number]) =>
    dayOrder.indexOf(slot.dayOfWeek) * MEAL_TYPES.length + MEAL_TYPES.indexOf(slot.mealType);
  return [...board.slotted]
    .sort((a, b) => rank(a) - rank(b))
    .map((slot) => ({
      day: DAY_SHORT_NAMES[slot.dayOfWeek],
      meal: slot.mealType,
      dishId: slot.dishId,
      title: slot.title,
    }));
}

function boardProposals(board: WeekBoard) {
  const names = new Map(board.members.map((member) => [member.id, member.displayName]));
  return board.proposals.map((proposal) => {
    const reactions: Record<string, number> = {};
    for (const reaction of board.reactions) {
      if (reaction.proposal_id !== proposal.id) continue;
      reactions[reaction.kind] = (reactions[reaction.kind] ?? 0) + 1;
    }
    return {
      id: proposal.id,
      dishId: proposal.dishId,
      title: proposal.title,
      note: proposal.note,
      proposer: proposal.proposerName,
      proposerIsAssistant: proposal.proposerIsAssistant,
      reactions,
      comments: board.comments
        .filter((comment) => comment.proposal_id === proposal.id)
        .map((comment) => ({
          author: (comment.member_id && names.get(comment.member_id)) ?? null,
          body: comment.body,
        })),
    };
  });
}

const BAD_DATE = "week_start must be a real date, written YYYY-MM-DD.";

const getWeek = defineTool({
  name: "get_week",
  description:
    "Get a week's meal board: the dishes slotted by day and meal, and the proposed ideas with their reactions and comments. Defaults to the current week in the household's timezone; any date picks the week containing it.",
  inputSchema: {
    week_start: z.iso
      .date()
      .optional()
      .describe("Any date (YYYY-MM-DD) in the week wanted. Defaults to this week."),
  },
  handler: async (ctx, { week_start }) => {
    const reads = checkReads(ctx.supabase);
    const { timezone, weekStartDay } = await loadWeekSettings(reads.client);
    if (reads.failed()) return fail(READ_FAILED);
    if (week_start !== undefined && !isValidIsoDate(week_start)) return fail(BAD_DATE);

    const weekStart =
      week_start === undefined
        ? currentWeekStart(new Date(), timezone, weekStartDay)
        : weekStartForDate(week_start, weekStartDay);
    const url = `${ctx.appUrl}/board?week=${weekStart}`;

    // Not resolveWeekId: it opens (upserts) the week, and a read must not
    // write. A week nobody has opened yet is an empty week.
    const { data: week, error } = await reads.client
      .from("weeks")
      .select("id")
      .eq("household_id", ctx.actor.householdId)
      .eq("start_date", weekStart)
      .maybeSingle();
    if (error) return fail(READ_FAILED);
    if (!week) return { ok: true, data: { weekStart, url, slots: [], proposals: [] } };

    const board = await loadWeekBoard(reads.client, week.id);
    if (reads.failed()) return fail(READ_FAILED);

    return {
      ok: true,
      data: {
        weekStart,
        url,
        slots: boardSlots(board, weekStartDay),
        proposals: boardProposals(board),
      },
    };
  },
});

const getGroceryList = defineTool({
  name: "get_grocery_list",
  description:
    "Get the household's current grocery list, grouped by store section in the household's aisle order.",
  inputSchema: {},
  handler: async (ctx) => {
    const reads = checkReads(ctx.supabase);
    const snapshot = await loadGroceryList(reads.client);
    if (reads.failed()) return fail(READ_FAILED);

    return {
      ok: true,
      data: {
        url: `${ctx.appUrl}/grocery`,
        sections: groupBySection(snapshot.items, snapshot.sections).map((group) => ({
          name: group.name,
          items: group.items.map((item) => ({
            name: item.name,
            quantity: item.quantity,
            unit: item.unit,
            checked: item.checked,
            haveIt: item.haveIt,
          })),
        })),
      },
    };
  },
});

export const READ_TOOLS: ToolDef[] = [listRecipes, getRecipe, getWeek, getGroceryList];
