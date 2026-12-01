"use client";

/**
 * The owner's queue of assistant accounts asking to join. Rendered for owners
 * only (the page decides); the approve/deny RPCs enforce that in the database.
 */

import { useActionState } from "react";

import { approveRequestAction, denyRequestAction } from "./actions";
import type { PendingRequest } from "./household-core";

export type PendingCard = PendingRequest & {
  /** `requestedAt` formatted on the server, so hydration can't disagree. */
  requestedLabel: string;
};

export function PendingRequests({ requests }: { requests: PendingCard[] }) {
  return (
    <section aria-labelledby="pending-assistants" className="space-y-3">
      <h2 id="pending-assistants" className="text-lg font-medium">
        Pending assistants
      </h2>
      <ul className="space-y-3">
        {requests.map((request) => (
          <RequestCard key={request.id} request={request} />
        ))}
      </ul>
    </section>
  );
}

/**
 * A refused request stays pending, so the card keeps both buttons after an
 * error. Both are disabled while either decision is in flight.
 */
function RequestCard({ request }: { request: PendingCard }) {
  const [approveState, approve, approving] = useActionState(
    approveRequestAction,
    null,
  );
  const [denyState, deny, denying] = useActionState(denyRequestAction, null);
  const busy = approving || denying;
  // The two decisions can fail with the same copy; say it once.
  const errors = new Set(
    [approveState?.error, denyState?.error].filter((e) => e !== undefined),
  );

  return (
    <li className="border-border space-y-3 rounded-lg border p-4">
      <div className="space-y-1">
        <p className="font-medium break-words">{request.displayName}</p>
        {request.requesterEmail ? (
          <p className="text-sm break-all">{request.requesterEmail}</p>
        ) : null}
        <p className="text-muted-foreground text-sm">
          Requested{" "}
          <time dateTime={request.requestedAt}>{request.requestedLabel}</time>
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        <form action={approve}>
          <input type="hidden" name="requestId" value={request.id} />
          <button
            type="submit"
            disabled={busy}
            aria-label={`Approve ${request.displayName}`}
            className="bg-primary text-primary-foreground rounded-md px-4 py-2 text-sm font-medium disabled:opacity-60"
          >
            Approve
          </button>
        </form>
        <form action={deny}>
          <input type="hidden" name="requestId" value={request.id} />
          <button
            type="submit"
            disabled={busy}
            aria-label={`Deny ${request.displayName}`}
            className="border-input rounded-md border px-4 py-2 text-sm font-medium disabled:opacity-60"
          >
            Deny
          </button>
        </form>
      </div>

      {[...errors].map((error) => (
        <p key={error} role="alert" className="text-destructive text-sm">
          {error}
        </p>
      ))}
    </li>
  );
}
