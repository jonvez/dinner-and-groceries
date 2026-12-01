"use client";

/**
 * Who is in the household. `removableBy` is set for the owner only, and gives
 * every row but their own a Remove button (`members_delete` is owner-only in the
 * database; the action refuses self-removal).
 */

import { useActionState } from "react";

import type { MemberView } from "@/app/board/week-core";
import { AssistantBadge } from "@/components/assistant-badge";

import { removeMemberAction } from "./actions";

export function MembersList({
  members,
  removableBy,
}: {
  members: MemberView[];
  /** The owner's own member id; null when the viewer may not remove anyone. */
  removableBy: string | null;
}) {
  return (
    <section aria-labelledby="household-members" className="space-y-3">
      <h2 id="household-members" className="text-lg font-medium">
        Members
      </h2>
      <ul
        aria-labelledby="household-members"
        className="border-border divide-border divide-y rounded-lg border"
      >
        {members.map((member) => (
          <MemberRow
            key={member.id}
            member={member}
            removable={removableBy !== null && member.id !== removableBy}
          />
        ))}
      </ul>
    </section>
  );
}

function MemberRow({
  member,
  removable,
}: {
  member: MemberView;
  removable: boolean;
}) {
  const [state, remove, removing] = useActionState(removeMemberAction, null);

  return (
    <li className="space-y-2 px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-medium break-words">{member.displayName}</span>
          {member.role === "assistant" ? <AssistantBadge /> : null}
        </div>
        {removable ? (
          <form action={remove}>
            <input type="hidden" name="memberId" value={member.id} />
            <button
              type="submit"
              disabled={removing}
              aria-label={`Remove ${member.displayName}`}
              className="text-destructive rounded-md px-2 py-2 text-sm underline underline-offset-4 disabled:opacity-60"
            >
              Remove
            </button>
          </form>
        ) : null}
      </div>
      {state ? (
        <p role="alert" className="text-destructive text-sm">
          {state.error}
        </p>
      ) : null}
    </li>
  );
}
