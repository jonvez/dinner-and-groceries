import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The `/household` Server Actions. The writes and their error mapping are
 * covered by `household-core.test.ts`; this file pins the boundary: the caller
 * is re-resolved from the VERIFIED session on every call, "who am I" never comes
 * from the form, and the screen is revalidated after a successful change.
 */

const mocks = vi.hoisted(() => ({
  actor: null as { householdId: string; memberId: string; weekStartDay: number } | null,
  client: { marker: "session-client" },
  approveRequest: vi.fn(),
  denyRequest: vi.fn(),
  removeMember: vi.fn(),
  revalidatePath: vi.fn(),
}));

vi.mock("@/lib/supabase/server-component", () => ({
  createServerComponentClient: async () => mocks.client as never,
}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/app/board/actor", () => ({
  GENERIC_ERROR: "Something went wrong. Reload and try again.",
  resolveActor: async () => mocks.actor,
}));
vi.mock("./household-core", () => ({
  approveRequest: mocks.approveRequest,
  denyRequest: mocks.denyRequest,
  removeMember: mocks.removeMember,
}));

const { approveRequestAction, denyRequestAction, removeMemberAction } =
  await import("./actions");

const GENERIC = "Something went wrong. Reload and try again.";

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.actor = { householdId: "hh-1", memberId: "m-owner", weekStartDay: 1 };
  mocks.approveRequest.mockResolvedValue({ ok: true, memberId: "m-bot" });
  mocks.denyRequest.mockResolvedValue({ ok: true });
  mocks.removeMember.mockResolvedValue({ ok: true });
});

const ACTIONS = [
  ["approveRequestAction", approveRequestAction, { requestId: "req-1" }],
  ["denyRequestAction", denyRequestAction, { requestId: "req-1" }],
  ["removeMemberAction", removeMemberAction, { memberId: "m-teen" }],
] as const;

describe.each(ACTIONS)("%s", (_name, action, fields) => {
  it("refuses an unresolved caller with a friendly message and writes nothing", async () => {
    mocks.actor = null;
    expect(await action(null, form(fields))).toEqual({ error: GENERIC });
    expect(mocks.approveRequest).not.toHaveBeenCalled();
    expect(mocks.denyRequest).not.toHaveBeenCalled();
    expect(mocks.removeMember).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("revalidates /household after a successful change", async () => {
    expect(await action(null, form(fields))).toBeNull();
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/household");
  });
});

describe("the writes", () => {
  it("approves the submitted request through the session client", async () => {
    await approveRequestAction(null, form({ requestId: "req-1" }));
    expect(mocks.approveRequest).toHaveBeenCalledWith(mocks.client, "req-1");
  });

  it("denies the submitted request through the session client", async () => {
    await denyRequestAction(null, form({ requestId: "req-1" }));
    expect(mocks.denyRequest).toHaveBeenCalledWith(mocks.client, "req-1");
  });

  it("takes selfMemberId from the session, never from the form", async () => {
    await removeMemberAction(
      null,
      form({ memberId: "m-teen", selfMemberId: "m-someone-else" }),
    );
    expect(mocks.removeMember).toHaveBeenCalledWith(mocks.client, {
      memberId: "m-teen",
      selfMemberId: "m-owner",
    });
  });
});

describe("a refused write", () => {
  it.each([
    ["approve", approveRequestAction, mocks.approveRequest],
    ["deny", denyRequestAction, mocks.denyRequest],
    ["remove", removeMemberAction, mocks.removeMember],
  ] as const)("returns the core's friendly copy (%s)", async (_n, action, core) => {
    core.mockResolvedValue({ ok: false, error: "Friendly copy." });
    expect(await action(null, form({}))).toEqual({ error: "Friendly copy." });
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });
});
