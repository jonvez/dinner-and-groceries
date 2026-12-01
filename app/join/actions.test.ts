import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The two invite-minting Server Actions differ only in the invite's `kind`. The
 * real `generateInvite` runs over a fake client, so the assertion is on the row
 * actually inserted.
 */

const mocks = vi.hoisted(() => {
  const inserts: Record<string, unknown>[] = [];
  const state = { userId: "owner-uid" as string | null };
  const client = {
    auth: {
      getUser: async () => ({
        data: { user: state.userId ? { id: state.userId } : null },
      }),
    },
    rpc: async () => ({ data: "hh-1" }),
    from: () => ({
      insert: (row: Record<string, unknown>) => {
        inserts.push(row);
        return {
          select: () => ({
            single: async () => ({
              data: { token: row.token, expires_at: null },
              error: null,
            }),
          }),
        };
      },
    }),
  };
  return { inserts, state, client };
});

vi.mock("@/lib/supabase/server-component", () => ({
  createServerComponentClient: async () => mocks.client as never,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers({ host: "example.test", "x-forwarded-proto": "https" }),
}));

const { generateAssistantInviteAction, generateInviteAction } = await import(
  "./actions"
);

beforeEach(() => {
  mocks.inserts.length = 0;
  mocks.state.userId = "owner-uid";
});

describe.each([
  ["generateInviteAction", generateInviteAction, "member"],
  ["generateAssistantInviteAction", generateAssistantInviteAction, "assistant"],
] as const)("%s", (_name, action, kind) => {
  it(`mints a '${kind}' invite for the caller's household and returns its link`, async () => {
    const state = await action(null, new FormData());

    expect(mocks.inserts).toHaveLength(1);
    expect(mocks.inserts[0]).toMatchObject({
      household_id: "hh-1",
      created_by: "owner-uid",
      kind,
    });
    expect(state).toEqual({
      url: `https://example.test/join/${mocks.inserts[0].token}`,
      expiresAt: null,
    });
  });

  it("mints nothing for a signed-out caller", async () => {
    mocks.state.userId = null;
    const state = await action(null, new FormData());

    expect(state).toEqual({
      error: "Your session expired. Please sign in again.",
    });
    expect(mocks.inserts).toHaveLength(0);
  });
});
