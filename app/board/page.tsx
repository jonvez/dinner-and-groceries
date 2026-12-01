import Link from "next/link";

import { AppNav } from "@/components/app-nav";
import { createServerComponentClient } from "@/lib/supabase/server-component";
import {
  addWeeks,
  currentWeekStart,
  isValidIsoDate,
  weekStartForDate,
} from "@/lib/week/boundary";
import { formatWeekRange } from "@/lib/week/labels";
import { getOrCreateWeek, loadWeekSettings } from "@/lib/week/open-week";

import { BoardGrid } from "./board-grid";
import { ProposalPool } from "./proposal-pool";
import { ProposeForm, type LibraryDish } from "./propose-form";
import { loadWeekBoard, type WeekBoard } from "./week-core";

// Per-user, session-dependent (and it lazily writes the week row): never
// prerender at build time.
export const dynamic = "force-dynamic";

/**
 * The weekly menu board (issue #8). The middleware guarantees a signed-in member
 * reaches here, so every query runs through the RLS-scoped cookie session.
 *
 * Flow:
 *   1. Resolve the household's timezone + week-start preference (ADR 0003).
 *   2. Determine the viewed week: a validated `?week=` param (normalized to the
 *      household's canonical boundary) or, by default, the current local week.
 *   3. Lazily UPSERT the week row (idempotent on UNIQUE(household_id, start_date)
 *      — reopening never duplicates).
 *   4. Render the day x meal-type grid, the week's proposal pool, and the
 *      propose / propose-again forms. Past + future weeks are reachable and
 *      editable (no lock).
 */
export default async function BoardPage({
  searchParams,
}: {
  searchParams: Promise<{ week?: string }>;
}) {
  const supabase = await createServerComponentClient();
  const { week: weekParam } = await searchParams;

  // 0) The verified session user — used to resolve the current member id (which
  //    reaction is "mine") and to attribute comments. Never trusted from input.
  const {
    data: { user },
  } = await supabase.auth.getUser();

  // 1) Household week settings (RLS scopes this to the caller's household).
  //    Shared with /grocery so both screens resolve the same week.
  const { timezone, weekStartDay } = await loadWeekSettings(supabase);

  // 2) Viewed week: validated param (normalized) or the current local week.
  const weekStart =
    weekParam && isValidIsoDate(weekParam)
      ? weekStartForDate(weekParam, weekStartDay)
      : currentWeekStart(new Date(), timezone, weekStartDay);

  // 3) Lazy, idempotent week creation. The denormalized household_id NOT NULL
  //    column is checked by the INSERT policy, so resolve it from the session's
  //    SECURITY DEFINER helper (never from input) before upserting.
  const { data: householdId } = await supabase.rpc("current_household_id");
  const week = householdId
    ? await getOrCreateWeek(supabase, { householdId, startDate: weekStart })
    : null;

  const weekId = week?.ok ? week.weekId : null;

  // 4) The week's pool, slotted dishes, members, reactions and comments. All
  //    RLS-scoped; the queries live in `./week-core`.
  const board: WeekBoard = weekId
    ? await loadWeekBoard(supabase, weekId)
    : {
        proposals: [],
        slotted: [],
        members: [],
        reactions: [],
        comments: [],
      };
  const currentMemberId =
    board.members.find((m) => m.userId === user?.id)?.id ?? "";
  const memberNames: Record<string, string> = Object.fromEntries(
    board.members.map((m) => [m.id, m.displayName]),
  );

  // 5) The recyclable dish library, for "propose again".
  const { data: libraryRows } = await supabase
    .from("dishes")
    .select("id, title")
    .order("title", { ascending: true });
  const libraryDishes: LibraryDish[] = libraryRows ?? [];

  const prevWeek = addWeeks(weekStart, -1);
  const nextWeek = addWeeks(weekStart, 1);
  const thisWeek = currentWeekStart(new Date(), timezone, weekStartDay);
  const isCurrent = weekStart === thisWeek;

  return (
    <>
      <AppNav />
      <main className="mx-auto max-w-3xl space-y-8 p-6">
        <header className="space-y-3">
          <h1 className="text-2xl font-semibold tracking-tight">
            Weekly menu
          </h1>

          <nav
            aria-label="Week navigation"
            className="flex items-center justify-between gap-2"
          >
            <Link
              href={`/board?week=${prevWeek}`}
              className="border-input rounded-md border px-3 py-1.5 text-sm"
              rel="prev"
            >
              ← Previous
            </Link>

            <div className="text-center">
              <span className="block text-sm font-medium">
                {formatWeekRange(weekStart)}
              </span>
              {isCurrent ? (
                <span className="text-muted-foreground text-xs">
                  This week
                </span>
              ) : (
                <Link
                  href={`/board?week=${thisWeek}`}
                  className="text-primary text-xs underline underline-offset-4"
                >
                  Jump to this week
                </Link>
              )}
            </div>

            <Link
              href={`/board?week=${nextWeek}`}
              className="border-input rounded-md border px-3 py-1.5 text-sm"
              rel="next"
            >
              Next →
            </Link>
          </nav>
        </header>

        {weekId ? (
          <>
            <BoardGrid
              weekStart={weekStart}
              weekStartDay={weekStartDay}
              slotted={board.slotted}
            />
            <ProposalPool
              householdId={householdId ?? ""}
              // The Realtime scope for `proposals` (#64): week_id is a real
              // column on the row, so another week's activity can't refresh
              // this page. RLS still enforces the household.
              weekId={weekId}
              currentMemberId={currentMemberId}
              weekStart={weekStart}
              weekStartDay={weekStartDay}
              initialProposals={board.proposals}
              initialReactions={board.reactions}
              initialComments={board.comments}
              memberNames={memberNames}
            />
            <section className="border-border space-y-4 rounded-lg border p-4">
              <ProposeForm weekStart={weekStart} libraryDishes={libraryDishes} />
            </section>
          </>
        ) : (
          <p className="text-destructive text-sm">
            We couldn&apos;t open this week. Please reload.
          </p>
        )}
      </main>
    </>
  );
}
