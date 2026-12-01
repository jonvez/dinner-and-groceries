import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AssistantBadge } from "./assistant-badge";

describe("AssistantBadge", () => {
  it("reads exactly Assistant", () => {
    render(<AssistantBadge />);
    expect(screen.getByText("Assistant", { exact: true })).toBeInTheDocument();
  });

  // `muted-foreground` on `muted` is about 4.3:1 in light mode, below WCAG AA.
  it("uses the full-contrast foreground on the muted pill", () => {
    render(<AssistantBadge />);
    const badge = screen.getByText("Assistant");
    expect(badge).toHaveClass("bg-muted", "text-foreground");
    expect(badge).not.toHaveClass("text-muted-foreground");
  });
});
