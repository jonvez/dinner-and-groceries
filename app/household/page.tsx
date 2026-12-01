import { resolveActor } from "@/app/board/actor";
import { AppNav } from "@/components/app-nav";
import { createServerComponentClient } from "@/lib/supabase/server-component";
import { loadWeekSettings } from "@/lib/week/open-week";

import { loadHousehold } from "./household-core";
import { MembersList } from "./members-list";
import { PendingRequests } from "./pending-requests";

// Per-user, session-dependent: never prerender at build time.
export const dynamic = "force-dynamic";

/** "Nov 12, 10:04 AM" in the household's local time (ADR 0003). */
function requestedLabel(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone,
  }).format(new Date(iso));
}

/**
 * Who is in the household. Every member sees the list; the OWNER also approves or
 * denies pending assistant requests and removes members.
 *
 * The owner controls are decided by the caller's ROLE, found by the member id
 * resolved from the VERIFIED session (#62) — never by whether anything is
 * pending, because RLS also returns a requester's own pending row to it. Hiding
 * them is convenience: the database enforces owner-only on every write.
 */
export default async function HouseholdPage() {
  const supabase = await createServerComponentClient();

  const actor = await resolveActor(supabase);
  const { members, pending } = await loadHousehold(supabase);
  const self = members.find((m) => m.id === actor?.memberId);
  // Fail closed: no resolved member, or not the owner.
  const ownerId = self?.role === "owner" ? self.id : null;

  const { timezone } = await loadWeekSettings(supabase);

  return (
    <>
      <AppNav />
      <main className="mx-auto max-w-3xl space-y-6 p-6">
        <h1 className="text-2xl font-semibold tracking-tight">
          Household members
        </h1>

        {ownerId && pending.length > 0 ? (
          <PendingRequests
            requests={pending.map((request) => ({
              ...request,
              requestedLabel: requestedLabel(request.requestedAt, timezone),
            }))}
          />
        ) : null}

        <MembersList members={members} removableBy={ownerId} />
      </main>
    </>
  );
}
