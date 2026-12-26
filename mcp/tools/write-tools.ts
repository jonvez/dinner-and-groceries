/**
 * The assistant's write tools: save a recipe, propose a dish for a week, and
 * add an item to the grocery list. Each one calls the same core the app's
 * Server Action calls, under the assistant's own session, so RLS scopes every
 * write to its household. The analytics event each action emits is emitted
 * here too, with the same name, payload and condition, attributed to the
 * assistant's member id, so the event log stays complete (spec R4).
 *
 * Errors: the cores' value-free validation copy (a blank title, a recipe over
 * its limits) passes through, since it tells the assistant what to fix. Every
 * other failure is `WRITE_FAILED`, or `NOT_FOUND_RECIPE` for a dish that
 * isn't in this household. Nothing from Postgres or PostgREST is returned.
 */
import { z } from "zod";

import { proposeExistingDish } from "@/app/board/actions-core";
import { resolveWeekId } from "@/app/board/actor";
import {
  BLANK_NAME_ERROR,
  MAX_ITEM_NAME_LENGTH,
  MAX_ITEM_UNIT_LENGTH,
  addAdHocItem,
} from "@/app/grocery/mutations-core";
import { loadRecipeDetail } from "@/app/recipes/[id]/detail-core";
import { emitEvent } from "@/lib/analytics/events";
import { countSteps, parseMethod, parseSpans } from "@/lib/recipes/method-parse";
import type { Phase } from "@/lib/recipes/method-parse";
import {
  RECIPE_NOT_FOUND,
  SAVE_FAILED,
  parseIngredientSections,
  saveRecipe,
} from "@/lib/recipes/save-recipe";
import type { RecipeInput } from "@/lib/recipes/save-recipe";
import { currentWeekStart, isValidIsoDate, weekStartForDate } from "@/lib/week/boundary";
import { loadWeekSettings } from "@/lib/week/open-week";
import { safeHttpUrl } from "@/lib/web/safe-url";

import { checkReads } from "./checked-client";
import { BAD_DATE, NOT_FOUND_RECIPE, WRITE_FAILED, defineTool, fail } from "./context";
import type { ToolContext, ToolDef } from "./types";

const minutes = (what: string) =>
  z.number().int().min(0).max(1440).optional().describe(`${what} time in minutes (0-1440).`);

const weekStart = z.iso
  .date()
  .optional()
  .describe("Any date (YYYY-MM-DD) in the week wanted. Defaults to this week.");

/**
 * Opens the week containing `rawWeekStart` (default: this week, in the
 * household's timezone), creating its row if nobody has opened it yet. Writes
 * may do that; proposing for next week needs it.
 */
async function openWeek(
  ctx: ToolContext,
  rawWeekStart: string | undefined,
): Promise<{ weekStart: string; weekId: string } | { error: string }> {
  if (rawWeekStart !== undefined && !isValidIsoDate(rawWeekStart)) return { error: BAD_DATE };

  let start: string;
  if (rawWeekStart === undefined) {
    const reads = checkReads(ctx.supabase);
    const { timezone } = await loadWeekSettings(reads.client);
    // A failed read falls back to a default timezone, which can be the wrong week.
    if (reads.failed()) return { error: WRITE_FAILED };
    start = currentWeekStart(new Date(), timezone, ctx.actor.weekStartDay);
  } else {
    start = weekStartForDate(rawWeekStart, ctx.actor.weekStartDay);
  }

  const week = await resolveWeekId(ctx.supabase, ctx.actor, start);
  if ("error" in week) return { error: WRITE_FAILED };
  return { weekStart: start, weekId: week.weekId };
}

/** The core's own copy for a save it refused, mapped to the tool's copy. */
function saveErrorMessage(error: string): string {
  if (error === RECIPE_NOT_FOUND) return NOT_FOUND_RECIPE;
  if (error === SAVE_FAILED) return WRITE_FAILED;
  return error;
}

/**
 * A recipe with ingredients but no `[[...]]` chip anywhere in its method: cook
 * mode then shows no amounts in the steps (#333). A warning, not a refusal:
 * some ingredients rightly never get a chip (salt to taste, a garnish), and
 * matching a chip to its ingredient line is too loose to block a save on.
 */
export const NO_CHIPS_WARNING =
  "No step shows an ingredient amount, so the cook has to scroll back up to the ingredient list. Wrap each ingredient where a step uses it, e.g. 'Add [[1 tbsp oyster sauce]].', and save again.";

/** Whether any step, note or intro line of the method holds a `[[...]]` chip. */
function hasChips(phases: Phase[]): boolean {
  const lines = phases.flatMap((p) => [
    p.title,
    ...p.intro,
    ...p.steps.flatMap((step) => [step.body, ...step.notes]),
  ]);
  return lines.some((line) => parseSpans(line).some((span) => span.kind === "ingredient"));
}

/** An update that would blank text the recipe has: refused rather than wiping it. */
export const KEEP_TEXT_ERROR =
  "ingredients_text and method_text replace the recipe's. To keep them, send the text get_recipe returned.";

const saveRecipeTool = defineTool(
  {
    name: "save_recipe",
    description:
      "Create a recipe, or update one by id. ingredients_text is one ingredient per line, with '## Section' lines for groups; method_text is numbered steps ('1. ...'), with '## Phase' lines for phases and '- ' lines for notes on the step above (the format get_recipe returns). Where a step uses an ingredient, wrap its amount and name in double brackets so cook mode shows it in the step, e.g. '2. Add [[1 tbsp oyster sauce]] and [[2 tsp fish sauce]].'; without them the cook has to scroll back up to the ingredient list. If no step has one, the result carries a warning. On an update, the ingredients and method are replaced by the text given, so to change only the title or servings, pass get_recipe's ingredientsText and methodText unchanged (text that parses to no ingredients or no steps, over a recipe that has some, is refused); any other field left out (servings, source_url, times, tags, the photo) keeps its saved value. Returns the recipe's id and URL.",
    inputSchema: {
      id: z.uuid().optional().describe("The recipe to update. Leave out to create a new one."),
      title: z.string().min(1).max(200),
      ingredients_text: z.string().describe("One ingredient per line; '## Section' opens a group."),
      method_text: z
        .string()
        .describe(
          "Numbered steps; '## Phase' opens a phase; '[[1 lb pork]]' shows an ingredient's amount in the step that uses it.",
        ),
      servings: z.string().max(100).optional().describe('For example "4" or "2 loaves".'),
      source_url: z.string().optional().describe("Where the recipe came from (http or https)."),
      prep_minutes: minutes("Prep"),
      cook_minutes: minutes("Cook"),
      total_minutes: minutes("Total"),
      tags: z.array(z.string()).optional().describe("Replaces the recipe's tags."),
    },
    handler: async (ctx, input) => {
      const fields = {
        title: input.title,
        ingredientsText: input.ingredients_text,
        methodText: input.method_text,
        // Omitted tags are left out of the save, which leaves them as stored.
        tags: input.tags,
      };

      let recipe: RecipeInput;
      if (input.id === undefined) {
        recipe = {
          ...fields,
          sourceUrl: input.source_url ?? null,
          servings: input.servings ?? null,
          prepMinutes: input.prep_minutes ?? null,
          cookMinutes: input.cook_minutes ?? null,
          totalMinutes: input.total_minutes ?? null,
        };
      } else {
        // save_recipe replaces the dish row wholesale, so a field the input
        // leaves out would be erased. Read the dish first and keep its values.
        // The read also proves the dish is in this household (RLS) before
        // anything is written.
        const reads = checkReads(ctx.supabase);
        const stored = await loadRecipeDetail(reads.client, input.id);
        if (reads.failed()) return fail(WRITE_FAILED);
        if (!stored) return fail(NOT_FOUND_RECIPE);
        // Both texts are required, so a model that only means to retitle may send
        // "" (or a bare "## Header", or prose with no numbered step) as filler.
        // The RPC replaces ingredients and steps with whatever the text parses
        // to, so judge the parse, not the blankness. These are the parsers
        // saveRecipe runs (it doesn't expose its result); if it ever parses
        // differently, this guard must follow.
        const storedPhases = stored.method?.phases ?? [];
        const storedHasSteps = storedPhases.some((p) => p.steps.length > 0);
        // Prose with no numbered steps is stored as phase intro, so a method can
        // hold content with zero steps; wiping that intro is a wipe too.
        const storedHasMethod = storedHasSteps || storedPhases.some((p) => p.intro.length > 0);
        const parsedPhases = parseMethod(input.method_text);
        const parsedSteps = countSteps(parsedPhases);
        const parsedHasIntro = parsedPhases.some((p) => p.intro.length > 0);
        if (
          (stored.ingredientGroups.length > 0 &&
            parseIngredientSections(input.ingredients_text).length === 0) ||
          (storedHasSteps && parsedSteps === 0) ||
          (storedHasMethod && parsedSteps === 0 && !parsedHasIntro)
        ) {
          return fail(KEEP_TEXT_ERROR);
        }
        // A non-blank source_url that isn't http(s) would be scrubbed to null and
        // erase the stored one; keep the stored one. A blank one still clears it.
        const unusableUrl =
          input.source_url !== undefined &&
          input.source_url.trim() !== "" &&
          safeHttpUrl(input.source_url) === null;
        const sourceUrl = unusableUrl ? stored.sourceUrl : (input.source_url ?? stored.sourceUrl);
        recipe = {
          ...fields,
          id: input.id,
          imageUrl: stored.imageUrl,
          sourceUrl,
          servings: input.servings ?? stored.servings,
          prepMinutes: input.prep_minutes ?? stored.prepMinutes,
          cookMinutes: input.cook_minutes ?? stored.cookMinutes,
          totalMinutes: input.total_minutes ?? stored.totalMinutes,
        };
      }

      const result = await saveRecipe(ctx.supabase, recipe);
      if (!result.ok) return fail(saveErrorMessage(result.error));

      // As saveIngestedDishAction: only a create with a source URL that
      // survived the scrub is an ingest. emitEvent never throws or fails a save.
      if (input.id === undefined && safeHttpUrl(input.source_url) !== null) {
        await emitEvent(ctx.supabase, {
          householdId: ctx.actor.householdId,
          memberId: ctx.actor.memberId,
          eventType: "recipe_ingested",
          payload: { dishId: result.dishId },
        });
      }

      const missingChips =
        parseIngredientSections(input.ingredients_text).length > 0 &&
        !hasChips(parseMethod(input.method_text));
      return {
        ok: true,
        data: {
          id: result.dishId,
          url: `${ctx.appUrl}/recipes/${result.dishId}`,
          ...(missingChips ? { warnings: [NO_CHIPS_WARNING] } : {}),
        },
      };
    },
  },
  WRITE_FAILED,
);

const proposeDish = defineTool(
  {
    name: "propose_dish",
    description:
      "Propose one of the household's recipes for a week's board, as an idea the family can react to. Defaults to this week; any date picks the week containing it. Returns the proposal's id and the board URL.",
    inputSchema: {
      dish_id: z.uuid().describe("The recipe's id, from list_recipes."),
      week_start: weekStart,
      note: z.string().max(500).optional().describe("A short note shown with the proposal."),
    },
    handler: async (ctx, input) => {
      // The dish must be one of this household's. RLS hides any other, and the
      // household filter is defense in depth; the proposals table's composite
      // (dish_id, household_id) key is the backstop. Checked before the week
      // is opened, so a bad id writes nothing at all.
      const reads = checkReads(ctx.supabase);
      const { data: dish } = await reads.client
        .from("dishes")
        .select("id")
        .eq("id", input.dish_id)
        .eq("household_id", ctx.actor.householdId)
        .maybeSingle();
      if (reads.failed()) return fail(WRITE_FAILED);
      if (!dish) return fail(NOT_FOUND_RECIPE);

      const week = await openWeek(ctx, input.week_start);
      if ("error" in week) return fail(week.error);

      const result = await proposeExistingDish(ctx.supabase, {
        householdId: ctx.actor.householdId,
        weekId: week.weekId,
        // Always the assistant itself: there is no input for it.
        proposedBy: ctx.actor.memberId,
        dishId: input.dish_id,
        note: input.note ?? "",
      });
      if (!result.ok) return fail(WRITE_FAILED);

      // As recycleDishAction (app/board/actions.ts).
      await emitEvent(ctx.supabase, {
        householdId: ctx.actor.householdId,
        memberId: ctx.actor.memberId,
        eventType: "proposal_created",
        payload: { proposalId: result.proposalId, dishId: input.dish_id, weekId: week.weekId },
      });

      return {
        ok: true,
        data: {
          proposalId: result.proposalId,
          url: `${ctx.appUrl}/board?week=${week.weekStart}`,
        },
      };
    },
  },
  WRITE_FAILED,
);

const addGroceryItem = defineTool(
  {
    name: "add_grocery_item",
    description:
      "Add an item to the household's grocery list. Quantity and unit are optional (\"eggs\" alone is fine). The item lands in the aisle of a known staple with the same name. Returns the item's name and the list URL.",
    inputSchema: {
      name: z.string().min(1).max(MAX_ITEM_NAME_LENGTH),
      quantity: z.number().positive().optional(),
      unit: z.string().max(MAX_ITEM_UNIT_LENGTH).optional().describe('For example "lb" or "dozen".'),
      week_start: weekStart,
    },
    handler: async (ctx, input) => {
      const week = await openWeek(ctx, input.week_start);
      if ("error" in week) return fail(week.error);

      const result = await addAdHocItem(ctx.supabase, {
        householdId: ctx.actor.householdId,
        weekId: week.weekId,
        name: input.name,
        quantity: input.quantity ?? null,
        unit: input.unit ?? null,
      });
      // The app's own add emits no event (app/grocery/actions.ts), so neither does this.
      if (!result.ok) {
        return fail(result.error === BLANK_NAME_ERROR ? BLANK_NAME_ERROR : WRITE_FAILED);
      }

      return { ok: true, data: { name: input.name.trim(), url: `${ctx.appUrl}/grocery` } };
    },
  },
  WRITE_FAILED,
);

export const WRITE_TOOLS: ToolDef[] = [saveRecipeTool, proposeDish, addGroceryItem];
