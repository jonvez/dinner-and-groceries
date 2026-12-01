/**
 * The MCP server's log. It goes to stderr only, because stdout carries the
 * protocol. Lines are fixed copy plus `describeError`; never a message body, an
 * argument, a token or any other value.
 */

const PREFIX = "[dinner-and-groceries-mcp]";

export function logLine(text: string): void {
  process.stderr.write(`${PREFIX} ${text}\n`);
}

/** A status or code that is a plain token (`PGRST116`, `ECONNREFUSED`), not a value. */
const PLAIN_CODE = /^[A-Za-z0-9_.-]{1,40}$/;

/** One error's class, integer `status` and plain-token `code`; nothing else. */
function describeOne(error: unknown): string {
  if (error === null) return "null";
  if (typeof error !== "object" && typeof error !== "function") {
    return `a thrown ${typeof error}`;
  }
  const parts = [error.constructor?.name || "Object"];
  const { status, code } = error as { status?: unknown; code?: unknown };
  if (typeof status === "number" && Number.isInteger(status)) parts.push(`status=${status}`);
  if (typeof code === "string" && PLAIN_CODE.test(code)) parts.push(`code=${code}`);
  if (typeof code === "number" && Number.isInteger(code)) parts.push(`code=${code}`);
  return parts.join(" ");
}

/**
 * What is safe to say about an error: its class, plus any numeric `status` and
 * plain-token `code`, and the same of its `cause`, one level deep. Enough to
 * tell a wrong URL (a fetch error) from a rejected sign-in, a refused anon key
 * (401) from a refused password (400), or a 429 from a 5xx, without the
 * message, which can quote input, SQL, a URL or a token.
 */
export function describeError(error: unknown): string {
  const described = describeOne(error);
  const cause =
    error !== null && typeof error === "object" ? (error as { cause?: unknown }).cause : undefined;
  return cause === undefined ? described : `${described} cause=(${describeOne(cause)})`;
}
