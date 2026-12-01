import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The owner's invite panel: the family invite, and the secondary "Connect an
 * assistant" invite. Both links render in the one `#invite-url` field, labelled
 * for what they are — an assistant link is not something to send to a person.
 */

const mocks = vi.hoisted(() => ({
  member: vi.fn(),
  assistant: vi.fn(),
  /** When set, the state the panel's hooks start from, by hook order. */
  initialStates: null as unknown[] | null,
}));

// Stands in for a result that arrived with no submit event: React replays a
// submission made before hydration straight into the action, skipping onSubmit.
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  let hook = 0;
  return {
    ...react,
    useActionState: (action: never, initial: never) => {
      const states = mocks.initialStates;
      const index = hook++ % 2;
      return react.useActionState(
        action,
        (states ? states[index] : initial) as never,
      );
    },
  };
});

vi.mock("./join/actions", () => ({
  generateInviteAction: () => mocks.member(),
  generateAssistantInviteAction: () => mocks.assistant(),
}));

import { InvitePanel } from "./invite-panel";

const MEMBER_URL = "https://example.test/join/member-token";
const ASSISTANT_URL = "https://example.test/join/assistant-token";
const ASSISTANT_LABEL = "Paste this into the assistant's setup command";

const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));

function expectLink(label: string, url: string) {
  const field = screen.getByLabelText(label);
  expect(field).toHaveAttribute("id", "invite-url");
  expect(field).toHaveValue(url);
  expect(document.querySelectorAll("#invite-url")).toHaveLength(1);
}

beforeEach(() => {
  mocks.initialStates = null;
  mocks.member.mockReset().mockResolvedValue({ url: MEMBER_URL, expiresAt: null });
  mocks.assistant
    .mockReset()
    .mockResolvedValue({ url: ASSISTANT_URL, expiresAt: null });
});

describe("InvitePanel", () => {
  it("shows no link until one is asked for", () => {
    render(<InvitePanel />);
    expect(document.getElementById("invite-url")).toBeNull();
  });

  it("offers Connect an assistant as a visually secondary button", () => {
    render(<InvitePanel />);
    const secondary = screen.getByRole("button", { name: "Connect an assistant" });
    expect(secondary).not.toHaveClass("bg-primary");
    expect(secondary).toHaveClass("border");
  });

  it("mints an assistant invite and labels it for the setup command", async () => {
    render(<InvitePanel />);
    click("Connect an assistant");

    await screen.findByLabelText(ASSISTANT_LABEL);
    expectLink(ASSISTANT_LABEL, ASSISTANT_URL);
    expect(mocks.member).not.toHaveBeenCalled();
  });

  it("shows whichever link was asked for last", async () => {
    render(<InvitePanel />);

    click("Create invite link");
    await screen.findByDisplayValue(MEMBER_URL);
    expectLink("Share this link", MEMBER_URL);

    click("Connect an assistant");
    await screen.findByDisplayValue(ASSISTANT_URL);
    expectLink(ASSISTANT_LABEL, ASSISTANT_URL);

    click("Create invite link");
    await screen.findByDisplayValue(MEMBER_URL);
    expectLink("Share this link", MEMBER_URL);
  });

  it("shows an assistant link that arrived without a submit event", () => {
    mocks.initialStates = [null, { url: ASSISTANT_URL, expiresAt: null }];
    render(<InvitePanel />);

    expectLink(ASSISTANT_LABEL, ASSISTANT_URL);
  });

  it("shows the friendly error when the assistant invite fails", async () => {
    mocks.assistant.mockResolvedValue({
      error: "We couldn't create an invite. Please try again.",
    });
    render(<InvitePanel />);
    click("Connect an assistant");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "We couldn't create an invite. Please try again.",
    );
    expect(document.getElementById("invite-url")).toBeNull();
  });
});
