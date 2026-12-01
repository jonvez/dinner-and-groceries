import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A refused request stays pending, so its card must still offer Deny (and
 * Approve), with the friendly error the action returned.
 */

type State = { error: string } | null;
type Action = (prev: State, formData: FormData) => Promise<State>;

const mocks = vi.hoisted(() => ({
  approve: vi.fn(),
  deny: vi.fn(),
}));

vi.mock("./actions", () => ({
  approveRequestAction: ((prev, data) => mocks.approve(prev, data)) as Action,
  denyRequestAction: ((prev, data) => mocks.deny(prev, data)) as Action,
}));

import { PendingRequests } from "./pending-requests";

const REQUESTS = [
  {
    id: "req-1",
    displayName: "Claude (e2e)",
    requesterEmail: "assistant@example.com",
    requestedAt: "2026-11-12T15:04:00.000Z",
    requestedLabel: "Nov 12, 10:04 AM",
  },
];

const ERROR = "Couldn't update that request. Reload and try again.";

beforeEach(() => {
  mocks.approve.mockReset();
  mocks.deny.mockReset();
});

describe("a pending request card", () => {
  it("keeps Deny available after a failed Approve, showing the error", async () => {
    mocks.approve.mockResolvedValue({ error: ERROR });
    mocks.deny.mockResolvedValue(null);
    render(<PendingRequests requests={REQUESTS} />);

    fireEvent.click(screen.getByRole("button", { name: "Approve Claude (e2e)" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(ERROR);

    const deny = screen.getByRole("button", { name: "Deny Claude (e2e)" });
    await vi.waitFor(() => expect(deny).toBeEnabled());
    fireEvent.click(deny);

    await vi.waitFor(() => expect(mocks.deny).toHaveBeenCalledTimes(1));
    const submitted = mocks.deny.mock.calls[0][1] as FormData;
    expect(submitted.get("requestId")).toBe("req-1");
  });

  it("shows the error from a failed Deny", async () => {
    mocks.deny.mockResolvedValue({ error: "That request was already decided." });
    render(<PendingRequests requests={REQUESTS} />);

    fireEvent.click(screen.getByRole("button", { name: "Deny Claude (e2e)" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "That request was already decided.",
    );
  });

  it("disables both buttons while a decision is in flight", async () => {
    let finish: (state: State) => void = () => {};
    mocks.approve.mockReturnValue(
      new Promise<State>((resolve) => {
        finish = resolve;
      }),
    );
    render(<PendingRequests requests={REQUESTS} />);
    const approve = screen.getByRole("button", { name: "Approve Claude (e2e)" });
    const deny = screen.getByRole("button", { name: "Deny Claude (e2e)" });

    fireEvent.click(approve);
    await vi.waitFor(() => expect(deny).toBeDisabled());
    expect(approve).toBeDisabled();

    finish(null);
    await vi.waitFor(() => expect(deny).toBeEnabled());
  });
});
