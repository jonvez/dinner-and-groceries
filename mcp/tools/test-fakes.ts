/**
 * A fake Supabase client for the tool tests: every query is recorded, filters
 * are not applied, and each table (or RPC) answers with the result it is given.
 * `maybeSingle()`/`single()` answer with the first row. With no rows,
 * `maybeSingle()` answers null and `single()` answers PostgREST's PGRST116
 * error, as the real client does (so a tool that reads a "may not exist" row
 * with `single()` fails here the way it would in production).
 */
import type { DbClient } from "../client";

export type FakeResult = { data?: unknown; error?: unknown };

export type FakeCall = { table: string; method: string; args: unknown[] };

export type FakeOptions = {
  user?: { id: string } | null;
  userError?: unknown;
  tables?: Record<string, FakeResult>;
  rpc?: Record<string, FakeResult>;
  /** Thrown by `from()` and `rpc()`, if given. */
  throws?: unknown;
};

/** A raw database error, distinctive enough to search every output for. */
export const RAW_ERROR = {
  message: 'relation "x" does not exist',
  details: "raw details text",
  hint: "raw hint text",
  code: "42P01",
};

/** What PostgREST answers when `single()` finds no row. */
export const NO_ROWS_ERROR = {
  code: "PGRST116",
  message: "JSON object requested, multiple (or no) rows returned",
  details: "The result contains 0 rows",
  hint: null,
};

export function fakeSupabase(options: FakeOptions = {}) {
  const calls: FakeCall[] = [];

  function builder(table: string, result: FakeResult) {
    let single: "maybeSingle" | "single" | null = null;
    const settle = () => {
      const error = result.error ?? null;
      if (single === null) return { data: result.data ?? null, error };
      const rows = Array.isArray(result.data) ? result.data : [];
      if (rows.length === 0 && single === "single" && error === null) {
        return { data: null, error: NO_ROWS_ERROR };
      }
      return { data: rows[0] ?? null, error };
    };
    const target: Record<string, unknown> = {
      then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
        return Promise.resolve(settle()).then(onFulfilled, onRejected);
      },
    };
    const chain = new Proxy(target, {
      get(object, prop) {
        if (prop === "then") return object.then;
        if (typeof prop !== "string") return undefined;
        return (...args: unknown[]) => {
          calls.push({ table, method: prop, args });
          if (prop === "maybeSingle" || prop === "single") single = prop;
          return chain;
        };
      },
    });
    return chain;
  }

  const client = {
    auth: {
      getUser: async () => ({
        data: { user: options.user === undefined ? { id: "user-1" } : options.user },
        error: options.userError ?? null,
      }),
    },
    from(table: string) {
      if (options.throws !== undefined) throw options.throws;
      calls.push({ table, method: "from", args: [table] });
      return builder(table, options.tables?.[table] ?? { data: [] });
    },
    rpc(name: string, args?: unknown) {
      if (options.throws !== undefined) throw options.throws;
      calls.push({ table: `rpc:${name}`, method: "rpc", args: [args] });
      return builder(`rpc:${name}`, options.rpc?.[name] ?? { data: null });
    },
  };

  return { client: client as unknown as DbClient, calls };
}

/** The calls made against one table, by method. */
export function callsTo(calls: FakeCall[], table: string, method?: string) {
  return calls.filter(
    (call) => call.table === table && (method === undefined || call.method === method),
  );
}
