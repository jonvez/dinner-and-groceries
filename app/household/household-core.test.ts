import { describe, expect, it } from "vitest";

import {
  approveRequest,
  denyRequest,
  loadHousehold,
  removeMember,
} from "./household-core";

/**
 * The household core over an INJECTED Supabase-like client — no live DB, no
 * Next.js. Who may see requests, decide them or delete members is enforced by
 * RLS and the SECURITY DEFINER RPCs (pgTAP); here we pin the queries, the
 * ordering, the self-removal refusal and the error mapping.
 */

type QueryResult = { data: unknown; error: unknown };

type Filter = { op: string; column: string; value?: unknown };

type Recorded = { table: string; columns: string; filters: Filter[] };

const ok = (data: unknown): QueryResult => ({ data, error: null });

/** Distinctive raw database text that must never come back to a caller. */
const RAW = "zz-raw-pg-text members_user_id_key";

const rawError = (code: string, message = RAW) => ({
  code,
  message,
  details: `${RAW} details`,
  hint: `${RAW} hint`,
});

const DECIDE_ERROR = "Couldn't update that request. Reload and try again.";
const DECIDED_ERROR = "That request was already decided.";
const REMOVE_ERROR = "Couldn't remove that member.";

function readClient(results: Record<string, QueryResult> = {}) {
  const selects: Recorded[] = [];

  const from = (table: string) => ({
    select: (columns: string) => {
      const filters: Filter[] = [];
      const result = results[table] ?? ok([]);
      const builder = {
        is(column: string, value: unknown) {
          filters.push({ op: "is", column, value });
          return builder;
        },
        order(column: string, value?: unknown) {
          filters.push({ op: "order", column, value });
          return builder;
        },
        then<T>(resolve: (r: QueryResult) => T) {
          selects.push({ table, columns, filters });
          return Promise.resolve(result).then(resolve);
        },
      };
      return builder;
    },
  });

  const client = { from } as unknown as Parameters<typeof loadHousehold>[0];
  return { client, selects };
}

function rpcClient(respond: () => QueryResult) {
  const calls: { fn: string; args: unknown }[] = [];
  const rpc = async (fn: string, args: unknown) => {
    calls.push({ fn, args });
    return respond();
  };
  const client = { rpc } as unknown as Parameters<typeof approveRequest>[0];
  return { client, calls };
}

function deleteClient(respond: () => QueryResult) {
  const deletes: Recorded[] = [];

  const from = (table: string) => ({
    delete: () => {
      const filters: Filter[] = [];
      const builder = {
        eq(column: string, value: unknown) {
          filters.push({ op: "eq", column, value });
          return builder;
        },
        neq(column: string, value: unknown) {
          filters.push({ op: "neq", column, value });
          return builder;
        },
        async select(columns: string) {
          deletes.push({ table, columns, filters });
          return respond();
        },
      };
      return builder;
    },
  });

  const client = { from } as unknown as Parameters<typeof removeMember>[0];
  return { client, deletes };
}

const memberRow = (id: string, displayName: string, role: string) => ({
  id,
  display_name: displayName,
  user_id: `user-${id}`,
  role,
});

describe("loadHousehold", () => {
  it("orders members owner first, then by name, whatever their role", async () => {
    const { client } = readClient({
      members: ok([
        memberRow("m1", "Zoe", "member"),
        memberRow("m2", "Claude", "assistant"),
        memberRow("m3", "Yusuf", "owner"),
        memberRow("m4", "alex", "member"),
      ]),
    });

    const { members } = await loadHousehold(client);

    expect(members.map((m) => m.displayName)).toEqual([
      "Yusuf",
      "alex",
      "Claude",
      "Zoe",
    ]);
  });

  it("maps member rows to MemberView", async () => {
    const { client } = readClient({
      members: ok([memberRow("m1", "Jon", "owner")]),
    });

    const { members } = await loadHousehold(client);

    expect(members).toEqual([
      { id: "m1", displayName: "Jon", userId: "user-m1", role: "owner" },
    ]);
  });

  it("asks for undecided requests only, oldest first", async () => {
    const { client, selects } = readClient();

    await loadHousehold(client);

    const query = selects.find((s) => s.table === "assistant_requests");
    expect(query?.filters).toEqual([
      { op: "is", column: "decision", value: null },
      { op: "order", column: "requested_at", value: { ascending: true } },
    ]);
  });

  it("maps request rows to PendingRequest, keeping a missing email null", async () => {
    const { client } = readClient({
      assistant_requests: ok([
        {
          id: "r1",
          display_name: "Claude",
          requester_email: "bot@example.test",
          requested_at: "2026-11-30T10:00:00.000Z",
        },
        {
          id: "r2",
          display_name: "Helper",
          requester_email: null,
          requested_at: "2026-12-01T10:00:00.000Z",
        },
      ]),
    });

    const { pending } = await loadHousehold(client);

    expect(pending).toEqual([
      {
        id: "r1",
        displayName: "Claude",
        requesterEmail: "bot@example.test",
        requestedAt: "2026-11-30T10:00:00.000Z",
      },
      {
        id: "r2",
        displayName: "Helper",
        requesterEmail: null,
        requestedAt: "2026-12-01T10:00:00.000Z",
      },
    ]);
  });

  it("degrades a failed read to empty lists without returning the raw error", async () => {
    const failed = { data: null, error: rawError("42501") };
    const { client } = readClient({
      members: failed,
      assistant_requests: failed,
    });

    expect(await loadHousehold(client)).toEqual({ members: [], pending: [] });
  });
});

/** Every failure either decision RPC can report, and the copy each one gets. */
const DECISION_FAILURES: [string, ReturnType<typeof rawError>, string][] = [
  [
    "22023 already decided (approve)",
    rawError("22023", `approve_assistant_request: already decided ${RAW}`),
    DECIDED_ERROR,
  ],
  [
    "22023 already decided (deny)",
    rawError("22023", `deny_assistant_request: already decided ${RAW}`),
    DECIDED_ERROR,
  ],
  [
    "22023 requester is not an assistant account",
    rawError(
      "22023",
      `approve_assistant_request: requester is not an assistant account ${RAW}`,
    ),
    DECIDE_ERROR,
  ],
  ["23505 already in a household", rawError("23505"), DECIDE_ERROR],
  ["P0002 request not found", rawError("P0002"), DECIDE_ERROR],
  ["42501 not the owner", rawError("42501"), DECIDE_ERROR],
  ["28000 not authenticated", rawError("28000"), DECIDE_ERROR],
  ["22P02 non-uuid id", rawError("22P02"), DECIDE_ERROR],
  ["an unknown code", rawError("XX000"), DECIDE_ERROR],
  [
    "another code whose message says already decided",
    rawError("XX000", `already decided ${RAW}`),
    DECIDE_ERROR,
  ],
];

describe.each([
  ["approveRequest", approveRequest, "approve_assistant_request"],
  ["denyRequest", denyRequest, "deny_assistant_request"],
] as const)("%s errors", (_name, decide, rpcName) => {
  it.each(DECISION_FAILURES)("maps %s", async (_case, error, copy) => {
    const { client, calls } = rpcClient(() => ({ data: null, error }));

    const result = await decide(client, "req-1");

    // toEqual on the whole result: nothing raw can ride along in another field.
    expect(result).toEqual({ ok: false, error: copy });
    expect(JSON.stringify(result)).not.toContain("zz-raw-pg-text");
    expect(calls).toEqual([{ fn: rpcName, args: { p_request_id: "req-1" } }]);
  });

  it("maps a thrown error to the generic copy", async () => {
    const { client } = rpcClient(() => {
      throw new Error(RAW);
    });

    const result = await decide(client, "req-1");

    expect(result).toEqual({ ok: false, error: DECIDE_ERROR });
  });
});

describe("approveRequest", () => {
  it("calls the approve RPC and returns the new member id", async () => {
    const { client, calls } = rpcClient(() => ok("member-9"));

    const result = await approveRequest(client, "req-1");

    expect(result).toEqual({ ok: true, memberId: "member-9" });
    expect(calls).toEqual([
      { fn: "approve_assistant_request", args: { p_request_id: "req-1" } },
    ]);
  });

  it("fails closed when the RPC returns no member id", async () => {
    const { client } = rpcClient(() => ok(null));

    const result = await approveRequest(client, "req-1");

    expect(result).toEqual({ ok: false, error: DECIDE_ERROR });
  });
});

describe("denyRequest", () => {
  it("calls the deny RPC and succeeds on its void result", async () => {
    const { client, calls } = rpcClient(() => ok(null));

    const result = await denyRequest(client, "req-1");

    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([
      { fn: "deny_assistant_request", args: { p_request_id: "req-1" } },
    ]);
  });
});

describe("removeMember", () => {
  const input = { memberId: "m-2", selfMemberId: "m-1" };

  it("refuses to remove yourself before any DB call", async () => {
    const { client, deletes } = deleteClient(() => ok([{ id: "m-1" }]));

    const result = await removeMember(client, {
      memberId: "m-1",
      selfMemberId: "m-1",
    });

    expect(result).toEqual({ ok: false, error: "You can't remove yourself." });
    expect(deletes).toEqual([]);
  });

  it("deletes that member, asking for the deleted id back", async () => {
    const { client, deletes } = deleteClient(() => ok([{ id: "m-2" }]));

    const result = await removeMember(client, input);

    expect(result).toEqual({ ok: true });
    expect(deletes).toHaveLength(1);
    expect(deletes[0].table).toBe("members");
    expect(deletes[0].columns).toBe("id");
    expect(deletes[0].filters).toContainEqual({
      op: "eq",
      column: "id",
      value: "m-2",
    });
  });

  it("also excludes yourself in the delete itself, so a respelled uuid cannot slip past", async () => {
    // Postgres reads `ABC…` and `abc…` as one uuid; a string comparison does not.
    const { client, deletes } = deleteClient(() => ok([]));

    const result = await removeMember(client, {
      memberId: "A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11",
      selfMemberId: "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
    });

    expect(deletes[0].filters).toContainEqual({
      op: "neq",
      column: "id",
      value: "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
    });
    expect(result).toEqual({ ok: false, error: REMOVE_ERROR });
  });

  it.each([
    ["zero rows were deleted", () => ok([])],
    ["no rows came back", () => ok(null)],
    [
      "the delete errors",
      () => ({ data: null, error: rawError("42501") }),
    ],
    [
      "the client throws",
      (): QueryResult => {
        throw new Error(RAW);
      },
    ],
  ])("reports a friendly failure when %s", async (_case, respond) => {
    const { client } = deleteClient(respond);

    const result = await removeMember(client, input);

    expect(result).toEqual({ ok: false, error: REMOVE_ERROR });
  });
});
