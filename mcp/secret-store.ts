/**
 * Where the assistant's secrets live: the macOS Keychain, reached through
 * `/usr/bin/security`. Values are never put in argv (any local user can list
 * it), logged, written to disk, or quoted in an error.
 */
import { execFile } from "node:child_process";

export interface SecretStore {
  get(account: string): Promise<string | null>;
  set(account: string, value: string): Promise<void>;
  delete(account: string): Promise<void>;
}

/** Deliberately says nothing about what was being read or written. */
export class KeychainError extends Error {
  override name = "KeychainError";
}

/** Runs `security` with `args`, writing `input` to its stdin. */
export type SecurityRunner = (
  args: readonly string[],
  input?: string,
) => Promise<{ code: number; stdout: string }>;

/** Long enough to type a password into a Keychain unlock prompt. */
const TIMEOUT_MS = 60_000;

/**
 * The real runner. `execFile` starts the program directly, so no shell parses
 * anything. stderr is dropped: `security` can quote its input there.
 */
export function execFileRunner(
  program = "/usr/bin/security",
): SecurityRunner {
  return (args, input) =>
    new Promise((resolve, reject) => {
      const child = execFile(
        program,
        [...args],
        { encoding: "utf8", timeout: TIMEOUT_MS },
        (error, stdout) => {
          if (!error) return resolve({ code: 0, stdout });
          if (typeof error.code === "number") {
            return resolve({ code: error.code, stdout });
          }
          // Not run, or killed. Node's own error quotes the command line.
          reject(new Error("The program did not finish"));
        },
      );
      // A child that exits early closes the pipe; its exit code tells the story.
      child.stdin?.on("error", () => {});
      child.stdin?.end(input ?? "");
    });
}

/** `security`'s exit status for "no such item". */
const ITEM_NOT_FOUND = 44;

/**
 * `security -i` reads at most this many bytes as one command. It would store the
 * start of a longer one, then run the rest as a command and print it.
 */
const MAX_LINE_BYTES = 4095;

function unavailable() {
  return new KeychainError("Keychain unavailable");
}

/** Quotes one word for `security -i`, where `\` escapes inside quotes. */
function quote(word: string) {
  // A line break would end the command and start another.
  if (/\p{Cc}/u.test(word)) throw unavailable();
  return `"${word.replace(/[\\"]/g, "\\$&")}"`;
}

/**
 * The value `set` stored. `Buffer.from(…, "base64")` skips whatever isn't
 * base64, so an item written some other way (by hand, say) would decode to
 * garbage: it must survive a round trip back to the same text instead.
 */
function decode(encoded: string) {
  const bytes = Buffer.from(encoded, "base64");
  const unpadded = (text: string) => text.replace(/=+$/, "");
  if (unpadded(bytes.toString("base64")) !== unpadded(encoded)) {
    throw new KeychainError("Keychain item unreadable; run setup again");
  }
  return bytes.toString("utf8");
}

/** Generic-password items of one service. Values are stored base64-encoded. */
export class KeychainStore implements SecretStore {
  readonly #service: string;
  readonly #run: SecurityRunner;

  constructor(service: string, run: SecurityRunner = execFileRunner()) {
    this.#service = service;
    this.#run = run;
  }

  async get(account: string): Promise<string | null> {
    const { code, stdout } = await this.#security([
      "find-generic-password",
      ...this.#item(account),
      "-w",
    ]);
    if (code === ITEM_NOT_FOUND) return null;
    if (code !== 0) throw unavailable();
    return decode(stdout.trim());
  }

  async set(account: string, value: string): Promise<void> {
    const encoded = Buffer.from(value, "utf8").toString("base64");
    const line = `add-generic-password -U -s ${quote(this.#service)} -a ${quote(account)} -w ${encoded}`;
    if (encoded === "" || Buffer.byteLength(line) > MAX_LINE_BYTES) {
      throw unavailable();
    }
    // The command goes in on stdin, which keeps the value out of argv.
    const { code } = await this.#security(["-i"], `${line}\n`);
    if (code !== 0) throw unavailable();
  }

  async delete(account: string): Promise<void> {
    const { code } = await this.#security([
      "delete-generic-password",
      ...this.#item(account),
    ]);
    if (code !== 0 && code !== ITEM_NOT_FOUND) throw unavailable();
  }

  #item(account: string) {
    return ["-s", this.#service, "-a", account];
  }

  async #security(args: string[], input?: string) {
    try {
      return await this.#run(args, input);
    } catch {
      // The cause is dropped on purpose: it may quote the input.
      throw unavailable();
    }
  }
}

/** For tests: the same contract, held in memory. */
export class MemoryStore implements SecretStore {
  readonly #values = new Map<string, string>();

  async get(account: string): Promise<string | null> {
    return this.#values.get(account) ?? null;
  }

  async set(account: string, value: string): Promise<void> {
    this.#values.set(account, value);
  }

  async delete(account: string): Promise<void> {
    this.#values.delete(account);
  }
}
