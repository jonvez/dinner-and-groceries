/**
 * A view of a Supabase client that remembers whether any query through it
 * failed.
 *
 * The app's read cores degrade on purpose: a failed read becomes an empty
 * array (or the default settings), so a page still renders. A tool can't
 * work that way. An empty ingredient list read back by an assistant and saved
 * again would wipe the recipe, and an empty board reads as "nothing planned".
 * So a tool runs the cores through this view and, if anything failed, answers
 * with its generic error instead of the degraded result. The cores and the
 * pages that use them stay exactly as they are.
 *
 * How: every object a `from()`/`rpc()` chain returns is wrapped, and its
 * `then` sees each result before the caller does. A result carrying an
 * `error`, or a rejection, marks the view failed. Results pass through
 * unchanged. Methods run on the real object (not the proxy), so builders
 * with private state still work. `auth` and other properties are not
 * wrapped.
 *
 * One view per tool call: the client is shared, the flag is not.
 */

type Thenable = {
  then: (
    onFulfilled?: (value: unknown) => unknown,
    onRejected?: (reason: unknown) => unknown,
  ) => unknown;
};

export type CheckedReads<C> = {
  client: C;
  /** Whether any query through `client` so far errored or rejected. */
  failed: () => boolean;
};

function hasError(result: unknown) {
  return (
    typeof result === "object" &&
    result !== null &&
    "error" in result &&
    Boolean((result as { error: unknown }).error)
  );
}

export function checkReads<C extends object>(supabase: C): CheckedReads<C> {
  let failed = false;

  function wrap<T>(value: T): T {
    if (typeof value !== "object" || value === null) return value;
    return new Proxy(value, {
      get(target, prop) {
        const member: unknown = Reflect.get(target, prop, target);
        if (typeof member !== "function") return member;
        if (prop === "then") {
          const then = member as Thenable["then"];
          return (
            onFulfilled?: (value: unknown) => unknown,
            onRejected?: (reason: unknown) => unknown,
          ) =>
            then.call(
              target,
              (result: unknown) => {
                if (hasError(result)) failed = true;
                return onFulfilled ? onFulfilled(result) : result;
              },
              (reason: unknown) => {
                failed = true;
                if (onRejected) return onRejected(reason);
                throw reason;
              },
            );
        }
        return (...args: unknown[]) =>
          wrap((member as (...a: unknown[]) => unknown).apply(target, args));
      },
    });
  }

  return { client: wrap(supabase), failed: () => failed };
}
