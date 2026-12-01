/**
 * The read half of the weekly board (issues #8–#10): one week's idea pool,
 * slotted dishes, members, and the pool's reactions and comments. Takes an
 * INJECTED Supabase-like client (like `app/grocery/list-core`), so the board
 * page and the MCP server's `get_week` share one set of queries.
 *
 * Keep it PURE: no "use server", no Next.js, no React, and `import type` only —
 * it is meant to be loaded by plain Node under type-stripping.
 *
 * Security: no `household_id` filter and no service-role key — RLS scopes every
 * read here to the caller's household (ADR 0003).
 *
 * Degradation: a failed read yields an empty array rather than throwing, and the
 * raw error is never returned, so the board still renders.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import type { Database } from "@/lib/database.types";
import type { MealType } from "@/lib/week/labels";

type DbClient = SupabaseClient<Database>;

type MemberRole = Database["public"]["Enums"]["member_role"];

export type ProposalView = {
  id: string;
  /** The library dish this proposal points at — the thing that gets slotted. */
  dishId: string;
  /** ISO timestamp; the nudge-sort tiebreaker (most-recent first). */
  createdAt: string;
  title: string;
  note: string | null;
  sourceUrl: string | null;
  proposerName: string | null;
  /** True when the proposer is an assistant member, not a person. */
  proposerIsAssistant: boolean;
};

/** A dish slotted into a specific (day_of_week, meal_type) cell of the week. */
export type SlottedDishView = {
  slotDishId: string;
  dishId: string;
  title: string;
  dayOfWeek: number;
  mealType: MealType;
};

export type MemberView = {
  id: string;
  displayName: string;
  userId: string;
  role: MemberRole;
};

export type ReactionRow = {
  id: string;
  proposal_id: string;
  member_id: string;
  kind: string;
};

export type CommentRow = {
  id: string;
  proposal_id: string;
  member_id: string | null;
  body: string;
  created_at: string;
};

export type WeekBoard = {
  proposals: ProposalView[];
  slotted: SlottedDishView[];
  members: MemberView[];
  reactions: ReactionRow[];
  comments: CommentRow[];
};

export async function loadWeekBoard(
  supabase: Pick<DbClient, "from">,
  weekId: string,
): Promise<WeekBoard> {
  // The week's proposal pool (+ dish + proposer).
  const { data: proposalRows } = await supabase
    .from("proposals")
    .select(
      "id, dish_id, created_at, note, dish:dishes(title, source_url), proposer:members(display_name, role)",
    )
    .eq("week_id", weekId)
    .order("created_at", { ascending: true });

  const proposals: ProposalView[] = (proposalRows ?? []).map((row) => {
    const dish = row.dish as { title: string; source_url: string | null } | null;
    const proposer = row.proposer as {
      display_name: string;
      role: MemberRole;
    } | null;
    return {
      id: row.id,
      dishId: row.dish_id,
      createdAt: row.created_at,
      title: dish?.title ?? "Untitled dish",
      note: row.note,
      sourceUrl: dish?.source_url ?? null,
      proposerName: proposer?.display_name ?? null,
      proposerIsAssistant: proposer?.role === "assistant",
    };
  });

  // The week's slotted dishes (issue #10): every slot_dishes row in this week's
  // slots, with its day+meal target and dish title. RLS scopes both tables to the
  // household.
  const { data: slotRows } = await supabase
    .from("slots")
    .select("day_of_week, meal_type, slot_dishes(id, dish_id, dish:dishes(title))")
    .eq("week_id", weekId);

  const slotted: SlottedDishView[] = (slotRows ?? []).flatMap((slot) => {
    const rows =
      (slot.slot_dishes as
        | { id: string; dish_id: string; dish: { title: string } | null }[]
        | null) ?? [];
    return rows.map((sd) => ({
      slotDishId: sd.id,
      dishId: sd.dish_id,
      title: sd.dish?.title ?? "Untitled dish",
      dayOfWeek: slot.day_of_week,
      mealType: slot.meal_type,
    }));
  });

  // The household's members, for attribution.
  const { data: memberRows } = await supabase
    .from("members")
    .select("id, display_name, user_id, role");

  const members: MemberView[] = (memberRows ?? []).map((m) => ({
    id: m.id,
    displayName: m.display_name,
    userId: m.user_id,
    role: m.role,
  }));

  // The week's social signals (issue #9): reactions + comments for the pool's
  // proposals. This server fetch is the correctness baseline — the board works
  // fully without Realtime; Realtime only pushes subsequent changes live.
  let reactions: ReactionRow[] = [];
  let comments: CommentRow[] = [];
  if (proposals.length > 0) {
    const proposalIds = proposals.map((p) => p.id);
    const { data: reactionRows } = await supabase
      .from("reactions")
      .select("id, proposal_id, member_id, kind")
      .in("proposal_id", proposalIds);
    reactions = reactionRows ?? [];

    const { data: commentRows } = await supabase
      .from("comments")
      .select("id, proposal_id, member_id, body, created_at")
      .in("proposal_id", proposalIds)
      .order("created_at", { ascending: true });
    comments = commentRows ?? [];
  }

  return { proposals, slotted, members, reactions, comments };
}
