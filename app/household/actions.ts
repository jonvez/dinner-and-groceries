"use server";

/**
 * Server Actions for `/household` — the thin Next.js boundary over
 * `household-core`. Each one builds the RLS-scoped cookie-session client (runs
 * as the signed-in user; no service-role key), re-resolves the caller from the
 * VERIFIED session, delegates, then revalidates the screen.
 *
 * The submitted id is untrusted: the approve/deny RPCs and the `members_delete`
 * policy are owner-only and household-scoped in the database. "Who am I" (the
 * self-removal guard) comes from the session, never from the form.
 */

import { revalidatePath } from "next/cache";

import { GENERIC_ERROR, resolveActor } from "@/app/board/actor";
import type { ActionResult } from "@/app/join/actions-core";
import { createServerComponentClient } from "@/lib/supabase/server-component";

import { approveRequest, denyRequest, removeMember } from "./household-core";

export type HouseholdActionState = { error: string } | null;

type Client = Awaited<ReturnType<typeof createServerComponentClient>>;

async function asActor(
  write: (
    supabase: Client,
    selfMemberId: string,
  ) => Promise<ActionResult<object>>,
): Promise<HouseholdActionState> {
  const supabase = await createServerComponentClient();
  const actor = await resolveActor(supabase);
  if (!actor) return { error: GENERIC_ERROR };

  const result = await write(supabase, actor.memberId);
  if (!result.ok) return { error: result.error };

  revalidatePath("/household");
  return null;
}

export async function approveRequestAction(
  _prev: HouseholdActionState,
  formData: FormData,
): Promise<HouseholdActionState> {
  return asActor((supabase) =>
    approveRequest(supabase, String(formData.get("requestId") ?? "")),
  );
}

export async function denyRequestAction(
  _prev: HouseholdActionState,
  formData: FormData,
): Promise<HouseholdActionState> {
  return asActor((supabase) =>
    denyRequest(supabase, String(formData.get("requestId") ?? "")),
  );
}

export async function removeMemberAction(
  _prev: HouseholdActionState,
  formData: FormData,
): Promise<HouseholdActionState> {
  return asActor((supabase, selfMemberId) =>
    removeMember(supabase, {
      memberId: String(formData.get("memberId") ?? ""),
      selfMemberId,
    }),
  );
}
