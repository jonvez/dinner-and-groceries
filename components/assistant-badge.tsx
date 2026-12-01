import type { JSX } from "react";

/** Marks a member, or something they did, as the household's assistant. */
export function AssistantBadge(): JSX.Element {
  return (
    <span className="bg-muted text-muted-foreground inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium">
      Assistant
    </span>
  );
}
