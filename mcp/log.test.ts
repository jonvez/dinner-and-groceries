// @vitest-environment node
import { AuthApiError, AuthRetryableFetchError } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ServiceUnavailableError, SetupRequiredError } from "./client";
import { describeError, logLine } from "./log";

const SECRET = "SECRET-rt-9f8e7d";
const URL_QUERY = `grant_type=password&refresh_token=${SECRET}`;
const BODY = `Invalid login credentials for robo@example.test / ${SECRET}`;

let stderr: ReturnType<typeof vi.spyOn>;
const logged = () => stderr.mock.calls.map((call: unknown[]) => String(call[0])).join("");

beforeEach(() => {
  stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("describeError", () => {
  it("names the class, an integer status and a plain-token code", () => {
    expect(describeError(new AuthApiError(BODY, 400, "invalid_credentials"))).toBe(
      "AuthApiError status=400 code=invalid_credentials",
    );
  });

  it("appends the cause's class, status and code", () => {
    const error = new ServiceUnavailableError("Can't reach", {
      cause: new AuthRetryableFetchError("Service Unavailable", 503),
    });

    expect(describeError(error)).toBe(
      "ServiceUnavailableError cause=(AuthRetryableFetchError status=503)",
    );
  });

  it("tells a refused anon key (401) from a refused password (400)", () => {
    const refused = (status: number, code: string) =>
      describeError(
        new SetupRequiredError("The assistant's sign-in was refused; run setup again", {
          cause: new AuthApiError(BODY, status, code),
        }),
      );

    expect(refused(400, "invalid_credentials")).toBe(
      "SetupRequiredError cause=(AuthApiError status=400 code=invalid_credentials)",
    );
    expect(refused(401, "no_authorization")).toBe(
      "SetupRequiredError cause=(AuthApiError status=401 code=no_authorization)",
    );
  });

  it("goes one level deep only", () => {
    const deepest = Object.assign(new Error(BODY), { status: 418 });
    const middle = new TypeError("fetch failed", { cause: deepest });
    const error = new ServiceUnavailableError("Can't reach", { cause: middle });

    expect(describeError(error)).toBe("ServiceUnavailableError cause=(TypeError)");
  });

  it("describes a cause that isn't an object by its type", () => {
    const error = new ServiceUnavailableError("Can't reach", { cause: BODY });

    expect(describeError(error)).toBe("ServiceUnavailableError cause=(a thrown string)");
  });

  it("says nothing of a cause that is absent", () => {
    expect(describeError(new SetupRequiredError("Run setup"))).toBe("SetupRequiredError");
  });
});

describe("a logged line", () => {
  // Every field an error can carry a value in: the message, a URL with a
  // query, a code that isn't a plain token, a status that isn't an integer,
  // and the same again on the cause and the cause's cause.
  const hostile = () => {
    const leak = (label: string) =>
      Object.assign(new Error(`${label}: ${BODY} at https://x.supabase.co/auth/v1/token?${URL_QUERY}`), {
        status: `401 ${SECRET}`,
        code: `token?${URL_QUERY}`,
        url: `https://x.supabase.co/auth/v1/token?${URL_QUERY}`,
      });
    const deepest = leak("deepest");
    const cause = Object.assign(leak("cause"), { cause: deepest });
    return Object.assign(new ServiceUnavailableError(`outer ${BODY}`, { cause }), {
      code: SECRET.repeat(3),
    });
  };

  it("never carries a message body, a token or a URL query", () => {
    logLine(`Couldn't start the assistant's session: ${describeError(hostile())}`);

    const line = logged();
    expect(line).toBe(
      "[dinner-and-groceries-mcp] Couldn't start the assistant's session: ServiceUnavailableError cause=(Error)\n",
    );
    for (const hidden of [SECRET, URL_QUERY, "?", "robo@example.test", "Invalid login", "supabase.co"]) {
      expect(line).not.toContain(hidden);
    }
  });
});
