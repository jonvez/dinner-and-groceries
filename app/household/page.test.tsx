import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

/**
 * `/household`: every member sees who is in the household; only the OWNER sees
 * pending assistant requests and the Remove buttons.
 *
 * The gate is the caller's ROLE, not whether the pending list is empty: RLS also
 * returns a requester's own pending row to it. Hiding the controls is
 * convenience, not security — the approve/deny RPCs and `members_delete` are
 * owner-only in the database.
 */

vi.mock("next/navigation", () => ({ usePathname: () => "/household" }));
vi.mock("@/app/session-actions", () => ({
  recordSessionStartAction: async () => ({ ok: true }),
}));
vi.mock("./actions", () => ({
  approveRequestAction: async () => null,
  denyRequestAction: async () => null,
  removeMemberAction: async () => null,
}));

type Row = Record<string, unknown>;
let client: unknown;

/**
 * The caller's RLS-scoped session client. `requests` is whatever RLS would
 * return to THIS caller.
 */
function signedInAs(
  userId: string | null,
  { members = HOUSEHOLD, requests = [] }: { members?: Row[]; requests?: Row[] } = {},
) {
  const tables: Record<string, Row[]> = {
    members,
    assistant_requests: requests,
    households: [{ timezone: "America/New_York", week_start_day: 1 }],
  };
  client = {
    auth: {
      getUser: async () => ({ data: { user: userId ? { id: userId } : null } }),
    },
    rpc: async () => ({
      data: members.some((m) => m.user_id === userId) ? "hh-1" : null,
    }),
    from: (table: string) => {
      let rows = [...(tables[table] ?? [])];
      const builder = {
        select: () => builder,
        eq: (column: string, value: unknown) => {
          rows = rows.filter((r) => r[column] === value);
          return builder;
        },
        is: () => builder,
        order: () => builder,
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
        then: <T,>(resolve: (r: { data: Row[]; error: null }) => T) =>
          Promise.resolve({ data: rows, error: null }).then(resolve),
      };
      return builder;
    },
  };
}

vi.mock("@/lib/supabase/server-component", () => ({
  createServerComponentClient: async () => client,
}));

const HOUSEHOLD: Row[] = [
  { id: "m-owner", user_id: "owner-uid", display_name: "Jon", role: "owner" },
  { id: "m-teen", user_id: "teen-uid", display_name: "Jojo", role: "member" },
  { id: "m-bot", user_id: "bot-uid", display_name: "Kitchen Bot", role: "assistant" },
];

const REQUEST: Row = {
  id: "req-1",
  display_name: "Claude (e2e)",
  requester_email: "assistant@example.com",
  requested_at: "2026-11-12T15:04:00.000Z",
};

import HouseholdPage from "./page";

const memberList = () => screen.getByRole("list", { name: "Members" });

const memberRow = (name: string) =>
  within(memberList()).getByText(name).closest("li") as HTMLElement;

function expectNoOwnerControls() {
  expect(screen.queryByRole("button", { name: /approve/i })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /deny/i })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /remove/i })).not.toBeInTheDocument();
  expect(
    screen.queryByRole("heading", { name: "Pending assistants" }),
  ).not.toBeInTheDocument();
}

describe("/household — the owner", () => {
  it("shows a pending request with its name, email, Approve and Deny", async () => {
    signedInAs("owner-uid", { requests: [REQUEST] });
    render(await HouseholdPage());

    const pending = screen.getByRole("region", { name: "Pending assistants" });
    expect(within(pending).getByText("Claude (e2e)")).toBeInTheDocument();
    expect(within(pending).getByText("assistant@example.com")).toBeInTheDocument();
    for (const name of ["Approve Claude (e2e)", "Deny Claude (e2e)"]) {
      const button = within(pending).getByRole("button", { name });
      expect(button.tagName).toBe("BUTTON");
      expect(button).toHaveAttribute("type", "submit");
      expect(
        button.closest("form")?.querySelector('input[name="requestId"]'),
      ).toHaveValue("req-1");
    }
  });

  it("shows when the request was made, in the household's timezone", async () => {
    signedInAs("owner-uid", { requests: [REQUEST] });
    const { container } = render(await HouseholdPage());

    const time = container.querySelector("time");
    expect(time).toHaveAttribute("datetime", "2026-11-12T15:04:00.000Z");
    expect(time?.textContent).toMatch(/Nov 12.*10:04\sAM/);
  });

  it("offers Remove on every member row except the owner's own", async () => {
    signedInAs("owner-uid");
    render(await HouseholdPage());

    expect(
      within(memberRow("Jon")).queryByRole("button", { name: /remove/i }),
    ).not.toBeInTheDocument();
    for (const [name, id] of [
      ["Jojo", "m-teen"],
      ["Kitchen Bot", "m-bot"],
    ]) {
      const button = within(memberRow(name)).getByRole("button", {
        name: `Remove ${name}`,
      });
      expect(
        button.closest("form")?.querySelector('input[name="memberId"]'),
      ).toHaveValue(id);
    }
  });

  it("hides the pending section when nothing is pending", async () => {
    signedInAs("owner-uid");
    render(await HouseholdPage());

    expect(
      screen.queryByRole("heading", { name: "Pending assistants" }),
    ).not.toBeInTheDocument();
  });
});

describe("/household — everyone else", () => {
  it("shows a plain member the member list and no owner controls", async () => {
    signedInAs("teen-uid");
    render(await HouseholdPage());

    for (const name of ["Jon", "Jojo", "Kitchen Bot"]) {
      expect(within(memberList()).getByText(name)).toBeInTheDocument();
    }
    expectNoOwnerControls();
  });

  it("shows a non-owner no Approve/Deny even when RLS returns its own pending row", async () => {
    signedInAs("teen-uid", { requests: [REQUEST] });
    render(await HouseholdPage());

    expectNoOwnerControls();
    expect(screen.queryByText("assistant@example.com")).not.toBeInTheDocument();
  });

  it("fails closed for a requester that is not a member yet", async () => {
    signedInAs("requester-uid", { members: [], requests: [REQUEST] });
    render(await HouseholdPage());

    expectNoOwnerControls();
  });
});

describe("/household — the assistant badge", () => {
  it("marks assistant members and nobody else", async () => {
    signedInAs("teen-uid");
    render(await HouseholdPage());

    expect(
      within(memberRow("Kitchen Bot")).getByText("Assistant", { exact: true }),
    ).toBeInTheDocument();
    for (const name of ["Jon", "Jojo"]) {
      expect(
        within(memberRow(name)).queryByText("Assistant"),
      ).not.toBeInTheDocument();
    }
  });
});
