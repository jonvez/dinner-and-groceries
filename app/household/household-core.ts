/**
 * The household core (MCP companion v1): who is in the household, which
 * assistant accounts are asking to join, and approving, denying or removing
 * them. Takes an INJECTED Supabase-like client (like `app/join/actions-core`).
 *
 * Keep it PURE: no "use server", no Next.js, no React, and `import type` only —
 * it is meant to be loaded by plain Node under type-stripping.
 *
 * Security: no `household_id` filter and no service-role key. RLS scopes the
 * reads (a request is visible to the household owner and its requester) and lets
 * only the owner delete a member; the SECURITY DEFINER RPCs check ownership
 * before deciding a request. Raw database errors are never returned.
 *
 * Degradation: a failed read yields an empty list rather than throwing.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import type { MemberView } from "@/app/board/week-core";
import type { ActionResult } from "@/app/join/actions-core";
import type { Database } from "@/lib/database.types";

type DbClient = SupabaseClient<Database>;

export type PendingRequest = {
  id: string;
  displayName: string;
  requesterEmail: string | null;
  /** ISO timestamp. */
  requestedAt: string;
};

export type HouseholdView = {
  members: MemberView[];
  pending: PendingRequest[];
};

/** A success that carries nothing (`{}`, in a spelling the lint rule allows). */
type NoData = Record<never, never>;

const ALREADY_DECIDED_ERROR = "That request was already decided.";
const DECIDE_ERROR = "Couldn't update that request. Reload and try again.";
const SELF_REMOVAL_ERROR = "You can't remove yourself.";
const REMOVE_ERROR = "Couldn't remove that member.";

// ---------------------------------------------------------------------------
// Load
// ---------------------------------------------------------------------------

function ownerFirstThenName(a: MemberView, b: MemberView): number {
  const ownerRank = Number(b.role === "owner") - Number(a.role === "owner");
  return ownerRank || a.displayName.localeCompare(b.displayName);
}

export async function loadHousehold(
  supabase: Pick<DbClient, "from">,
): Promise<HouseholdView> {
  const { data: memberRows } = await supabase
    .from("members")
    .select("id, display_name, user_id, role");

  const members: MemberView[] = (memberRows ?? [])
    .map((m) => ({
      id: m.id,
      displayName: m.display_name,
      userId: m.user_id,
      role: m.role,
    }))
    .sort(ownerFirstThenName);

  const { data: requestRows } = await supabase
    .from("assistant_requests")
    .select("id, display_name, requester_email, requested_at")
    .is("decision", null)
    .order("requested_at", { ascending: true });

  const pending: PendingRequest[] = (requestRows ?? []).map((r) => ({
    id: r.id,
    displayName: r.display_name,
    requesterEmail: r.requester_email,
    requestedAt: r.requested_at,
  }));

  return { members, pending };
}

// ---------------------------------------------------------------------------
// Approve / deny
// ---------------------------------------------------------------------------

/**
 * `22023` is shared with other refusals (e.g. "requester is not an assistant
 * account"), so the message decides too. Everything else gets one generic line.
 */
function decisionError(error: { code?: string; message?: string }): string {
  return error.code === "22023" && error.message?.includes("already decided")
    ? ALREADY_DECIDED_ERROR
    : DECIDE_ERROR;
}

export async function approveRequest(
  supabase: Pick<DbClient, "rpc">,
  requestId: string,
): Promise<ActionResult<{ memberId: string }>> {
  try {
    const { data, error } = await supabase.rpc("approve_assistant_request", {
      p_request_id: requestId,
    });
    if (error) return { ok: false, error: decisionError(error) };
    if (!data) return { ok: false, error: DECIDE_ERROR };
    return { ok: true, memberId: data };
  } catch {
    return { ok: false, error: DECIDE_ERROR };
  }
}

export async function denyRequest(
  supabase: Pick<DbClient, "rpc">,
  requestId: string,
): Promise<ActionResult<NoData>> {
  try {
    const { error } = await supabase.rpc("deny_assistant_request", {
      p_request_id: requestId,
    });
    if (error) return { ok: false, error: decisionError(error) };
    return { ok: true };
  } catch {
    return { ok: false, error: DECIDE_ERROR };
  }
}

// ---------------------------------------------------------------------------
// Remove a member
// ---------------------------------------------------------------------------

export async function removeMember(
  supabase: Pick<DbClient, "from">,
  input: { memberId: string; selfMemberId: string },
): Promise<ActionResult<NoData>> {
  if (input.memberId === input.selfMemberId) {
    return { ok: false, error: SELF_REMOVAL_ERROR };
  }

  try {
    // `neq` repeats the self check where uuids compare as uuids: `memberId` is
    // untrusted, and another spelling of your own id passes the string check.
    // `select` returns the deleted rows — an RLS-refused delete is not an error,
    // it just matches nothing.
    const { data, error } = await supabase
      .from("members")
      .delete()
      .eq("id", input.memberId)
      .neq("id", input.selfMemberId)
      .select("id");

    if (error || !data || data.length === 0) {
      return { ok: false, error: REMOVE_ERROR };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: REMOVE_ERROR };
  }
}
