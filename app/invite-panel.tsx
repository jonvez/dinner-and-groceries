"use client";

/**
 * Owner-only invite generator (issue #6, criterion 2). Rendered on the home
 * screen for owners. Minting + the share URL come from `generateInviteAction`
 * (a person) or `generateAssistantInviteAction` (an assistant's setup command);
 * owner-gating is RLS-enforced server-side (a non-owner's insert is denied), so
 * this UI is a convenience, not the security boundary.
 */

import { useActionState, useState } from "react";

import {
  generateAssistantInviteAction,
  generateInviteAction,
  type InviteState,
} from "./join/actions";

function isInvite(state: InviteState): state is { url: string; expiresAt: string | null } {
  return state !== null && "url" in state;
}

export function InvitePanel() {
  const [memberState, action, pending] = useActionState<InviteState, FormData>(
    generateInviteAction,
    null,
  );
  const [assistantState, assistantAction, assistantPending] = useActionState<
    InviteState,
    FormData
  >(generateAssistantInviteAction, null);
  // One result is shown at a time: whichever button was pressed last. A press
  // replayed from before hydration skips `onSubmit`, so until one is seen, the
  // result that exists decides.
  const [pressed, setKind] = useState<"member" | "assistant" | null>(null);
  const kind = pressed ?? (assistantState ? "assistant" : "member");
  const state = kind === "assistant" ? assistantState : memberState;

  return (
    <section className="border-border w-full max-w-md space-y-3 rounded-lg border p-4 text-left">
      <h2 className="text-lg font-medium">Invite your family</h2>
      <p className="text-muted-foreground text-sm">
        Generate a single-use link that expires in 7 days.
      </p>

      <div className="flex flex-wrap gap-2">
        <form action={action} onSubmit={() => setKind("member")}>
          <button
            type="submit"
            disabled={pending}
            className="bg-primary text-primary-foreground rounded-md px-4 py-2 text-sm font-medium disabled:opacity-60"
          >
            {pending ? "Generating…" : "Create invite link"}
          </button>
        </form>
        <form action={assistantAction} onSubmit={() => setKind("assistant")}>
          <button
            type="submit"
            disabled={assistantPending}
            className="border-input rounded-md border px-4 py-2 text-sm font-medium disabled:opacity-60"
          >
            {assistantPending ? "Generating…" : "Connect an assistant"}
          </button>
        </form>
      </div>

      {isInvite(state) ? (
        <div className="space-y-1">
          <label className="text-sm font-medium" htmlFor="invite-url">
            {kind === "assistant"
              ? "Paste this into the assistant's setup command"
              : "Share this link"}
          </label>
          <input
            id="invite-url"
            readOnly
            value={state.url}
            onFocus={(e) => e.currentTarget.select()}
            className="border-input bg-muted w-full rounded-md border px-3 py-2 font-mono text-xs"
          />
        </div>
      ) : null}

      {state !== null && "error" in state ? (
        <p role="alert" className="text-destructive text-sm">
          {state.error}
        </p>
      ) : null}
    </section>
  );
}
