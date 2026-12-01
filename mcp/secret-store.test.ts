// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  KeychainError,
  KeychainStore,
  MemoryStore,
  execFileRunner,
  type SecurityRunner,
} from "./secret-store";

/**
 * No test here touches a real Keychain: `KeychainStore` gets an injected
 * runner, and the real runner is pointed at Node instead of
 * `/usr/bin/security`.
 */
const SERVICE = "test-service";
const SECRET = 'hunter2-Sup3r "secret"\nsecond-line ünïcode';
const ENCODED = Buffer.from(SECRET, "utf8").toString("base64");
/** The longest line `security -i` reads as one command, without the newline. */
const MAX_LINE_BYTES = 4095;

type Call = { args: readonly string[]; input: string | undefined };

function fakeRunner(result: { code?: number; stdout?: string } = {}) {
  const calls: Call[] = [];
  const run: SecurityRunner = async (args, input) => {
    calls.push({ args, input });
    return { code: result.code ?? 0, stdout: result.stdout ?? "" };
  };
  return { calls, run };
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a rejection");
}

/** Everything a thrown error could show someone. */
function errorText(error: Error) {
  return `${String(error)}\n${error.message}\n${error.stack}\n${String(error.cause)}\n${JSON.stringify(error)}`;
}

function expectSafeKeychainError(error: Error, ...hidden: string[]) {
  expect(error).toBeInstanceOf(KeychainError);
  expect(error.message).toBe("Keychain unavailable");
  expect(error.cause).toBeUndefined();
  for (const value of hidden) expect(errorText(error)).not.toContain(value);
}

const consoleOutput: unknown[] = [];

beforeEach(() => {
  consoleOutput.length = 0;
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleOutput.push(...args);
    });
  }
});

afterEach(() => {
  // The store itself logs nothing, ever.
  expect(consoleOutput).toEqual([]);
  vi.restoreAllMocks();
});

describe("KeychainStore.set", () => {
  it("sends the command to `security -i` on stdin", async () => {
    const { calls, run } = fakeRunner();

    await new KeychainStore(SERVICE, run).set("session", SECRET);

    expect(calls).toEqual([
      {
        args: ["-i"],
        input: `add-generic-password -U -s "test-service" -a "session" -w ${ENCODED}\n`,
      },
    ]);
  });

  it("puts no part of the secret in argv", async () => {
    const { calls, run } = fakeRunner();

    await new KeychainStore(SERVICE, run).set("password", SECRET);

    const argv = calls.flatMap((call) => call.args).join(" ");
    for (const text of [SECRET, ENCODED]) {
      for (let start = 0; start + 4 <= text.length; start += 1) {
        expect(argv).not.toContain(text.slice(start, start + 4));
      }
    }
    // Not even in the clear on stdin: only the encoded form travels.
    expect(calls[0]!.input).not.toContain("hunter2");
  });

  // `security -i` splits its input like a shell: quotes group, `\` escapes.
  it("quotes names holding spaces, quotes and backslashes", async () => {
    const { calls, run } = fakeRunner();

    await new KeychainStore('my "odd" service', run).set(
      "a b\\c' -w x",
      "value",
    );

    expect(calls[0]!.input).toBe(
      `add-generic-password -U -s "my \\"odd\\" service" -a "a b\\\\c' -w x" -w ${Buffer.from("value").toString("base64")}\n`,
    );
  });

  // A newline would end the command and start another one.
  it.each(["\n", "\r", "\0"])(
    "refuses a name holding control character %j, without running anything",
    async (control) => {
      const { calls, run } = fakeRunner();

      const badService = new KeychainStore(`svc${control}quit`, run);
      const badAccount = new KeychainStore(SERVICE, run);

      expectSafeKeychainError(
        await rejection(badService.set("session", SECRET)),
        SECRET,
        ENCODED,
      );
      expectSafeKeychainError(
        await rejection(badAccount.set(`acct${control}quit`, SECRET)),
        SECRET,
        ENCODED,
        "acct",
      );
      expect(calls).toEqual([]);
    },
  );

  // Past its line buffer, `security -i` stores a truncated value and then runs
  // the remainder as a command, printing it to stderr.
  describe("line length", () => {
    // `é` is one character but two bytes: the limit is in bytes.
    const service = "é-service";
    const overhead = Buffer.byteLength(
      `add-generic-password -U -s "${service}" -a "session" -w `,
    );
    /** The longest value whose base64 still fits on the line. */
    const longest = Math.floor((MAX_LINE_BYTES - overhead) / 4) * 3;

    it("accepts the longest line that fits", async () => {
      const { calls, run } = fakeRunner();

      await new KeychainStore(service, run).set("session", "x".repeat(longest));

      const line = calls[0]!.input!.slice(0, -1);
      expect(Buffer.byteLength(line)).toBeLessThanOrEqual(MAX_LINE_BYTES);
      expect(Buffer.byteLength(line)).toBeGreaterThan(MAX_LINE_BYTES - 4);
    });

    it("refuses a longer one without running anything", async () => {
      const { calls, run } = fakeRunner();
      const value = "x".repeat(longest + 1);

      const error = await rejection(
        new KeychainStore(service, run).set("session", value),
      );

      expectSafeKeychainError(error, "xxxx", "eHh4");
      expect(calls).toEqual([]);
    });
  });

  it("refuses an empty value, which would leave `-w` without an argument", async () => {
    const { calls, run } = fakeRunner();

    const error = await rejection(
      new KeychainStore(SERVICE, run).set("session", ""),
    );

    expectSafeKeychainError(error);
    expect(calls).toEqual([]);
  });

  it("reports a failed write without the value or account", async () => {
    const { run } = fakeRunner({ code: 51, stdout: ENCODED });

    const error = await rejection(
      new KeychainStore(SERVICE, run).set("account-name", SECRET),
    );

    expectSafeKeychainError(error, SECRET, ENCODED, "account-name");
  });

  it("discards a runner failure, which may quote what it was given", async () => {
    const run: SecurityRunner = async (args, input) => {
      throw new Error(`Command failed: ${args.join(" ")} ${input} ${SECRET}`);
    };

    const error = await rejection(
      new KeychainStore(SERVICE, run).set("account-name", SECRET),
    );

    expectSafeKeychainError(error, SECRET, ENCODED, "account-name");
  });
});

describe("KeychainStore.get", () => {
  it("asks for the password alone and decodes it", async () => {
    const { calls, run } = fakeRunner({ stdout: `${ENCODED}\n` });

    const value = await new KeychainStore(SERVICE, run).get("session");

    expect(value).toBe(SECRET);
    expect(calls).toEqual([
      {
        args: [
          "find-generic-password",
          "-s",
          SERVICE,
          "-a",
          "session",
          "-w",
        ],
        input: undefined,
      },
    ]);
  });

  it("accepts base64 written without its padding", async () => {
    const unpadded = Buffer.from("ab").toString("base64").replace(/=+$/, "");
    const { run } = fakeRunner({ stdout: `${unpadded}\n` });

    await expect(new KeychainStore(SERVICE, run).get("session")).resolves.toBe(
      "ab",
    );
  });

  // An item made by hand (`security add-generic-password -w <plaintext>`) would
  // otherwise decode to garbage and surface later as a refused sign-in.
  it.each([
    ["plain text", "hunter2-plain-text"],
    ["base64 with junk in it", `${ENCODED.slice(0, 8)}!!${ENCODED.slice(8)}`],
    ["base64 cut short", ENCODED.slice(0, 5)],
  ])("refuses an item holding %s, without quoting it", async (_, stdout) => {
    const { run } = fakeRunner({ stdout: `${stdout}\n` });

    const error = await rejection(
      new KeychainStore(SERVICE, run).get("account-name"),
    );

    expect(error).toBeInstanceOf(KeychainError);
    expect(error.message).toBe("Keychain item unreadable; run setup again");
    expect(error.cause).toBeUndefined();
    for (const hidden of [stdout, "account-name", "hunter2"]) {
      expect(errorText(error)).not.toContain(hidden);
    }
  });

  it("returns null when there is no such item (exit 44)", async () => {
    const { run } = fakeRunner({ code: 44 });

    await expect(new KeychainStore(SERVICE, run).get("email")).resolves.toBe(
      null,
    );
  });

  it("throws on any other exit code, without the account or value", async () => {
    const { run } = fakeRunner({ code: 51, stdout: ENCODED });

    const error = await rejection(
      new KeychainStore(SERVICE, run).get("account-name"),
    );

    expectSafeKeychainError(error, SECRET, ENCODED, "account-name");
  });

  it("discards a runner failure", async () => {
    const run: SecurityRunner = async () => {
      throw new Error("spawn failed for account-name");
    };

    const error = await rejection(
      new KeychainStore(SERVICE, run).get("account-name"),
    );

    expectSafeKeychainError(error, "account-name");
  });
});

describe("KeychainStore.delete", () => {
  it("deletes the item", async () => {
    const { calls, run } = fakeRunner();

    await new KeychainStore(SERVICE, run).delete("session");

    expect(calls).toEqual([
      {
        args: ["delete-generic-password", "-s", SERVICE, "-a", "session"],
        input: undefined,
      },
    ]);
  });

  it("treats an item that is already gone as deleted", async () => {
    const { run } = fakeRunner({ code: 44 });

    await expect(
      new KeychainStore(SERVICE, run).delete("session"),
    ).resolves.toBeUndefined();
  });

  it("throws on any other exit code, without the account", async () => {
    const { run } = fakeRunner({ code: 51 });

    const error = await rejection(
      new KeychainStore(SERVICE, run).delete("account-name"),
    );

    expectSafeKeychainError(error, "account-name");
  });
});

describe("execFileRunner", () => {
  const run = execFileRunner(process.execPath);
  const echo = `
    let input = "";
    process.stdin.on("data", (chunk) => (input += chunk));
    process.stdin.on("end", () => {
      console.error("noise on stderr");
      process.stdout.write(JSON.stringify({ args: process.argv.slice(1), input }));
    });`;

  it("passes argv through with no shell, and writes stdin", async () => {
    const args = ["a b", '"quoted"', "$(echo no)", "; exit 9", "*"];

    const result = await run(["-e", echo, "--", ...args], "typed on stdin\n");

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      args,
      input: "typed on stdin\n",
    });
    // stderr can quote a command line, so it is not handed back at all.
    expect(Object.keys(result).sort()).toEqual(["code", "stdout"]);
  });

  it("closes stdin when there is nothing to write", async () => {
    const result = await run(["-e", echo]);

    expect(JSON.parse(result.stdout).input).toBe("");
  });

  it("returns a non-zero exit code rather than throwing", async () => {
    await expect(run(["-e", "process.exit(44)"])).resolves.toMatchObject({
      code: 44,
    });
  });

  it("survives a child that exits without reading stdin", async () => {
    await expect(
      run(["-e", "process.exit(3)"], "x".repeat(1_000_000)),
    ).resolves.toMatchObject({ code: 3 });
  });

  it("rejects when the program cannot be run, without quoting the input", async () => {
    const missing = execFileRunner("/nonexistent/security");

    const error = await rejection(missing(["-i"], "stdin-secret"));

    expect(errorText(error)).not.toContain("stdin-secret");
  });
});

describe("MemoryStore", () => {
  it("gets, sets and deletes by account", async () => {
    const store = new MemoryStore();

    await expect(store.get("email")).resolves.toBeNull();
    await store.set("email", "a@example.test");
    await store.set("password", "pw");
    await expect(store.get("email")).resolves.toBe("a@example.test");
    await store.delete("email");
    await expect(store.get("email")).resolves.toBeNull();
    await expect(store.get("password")).resolves.toBe("pw");
  });
});
