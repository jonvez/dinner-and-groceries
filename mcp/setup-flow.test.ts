// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import { ServiceUnavailableError, SetupRequiredError } from "./client";
import type { DbClient } from "./client";
import { KeychainError, MemoryStore } from "./secret-store";
import type { SecretStore } from "./secret-store";
import {
  ALREADY_REQUESTED,
  BAD_INVITE,
  BAD_LINK,
  BAD_NAME,
  INPUT_ENDED,
  KEYCHAIN_FAILED,
  NOT_AN_ASSISTANT,
  REQUEST_FAILED,
  SIGN_IN_REFUSED,
  inviteTokenFromLink,
  runSetup,
} from "./setup-flow";
import type { SetupIo } from "./setup-flow";

const EMAIL = "robo@example.test";
const PASSWORD = "Pa55-word-SENTINEL";
const TOKEN = "TOKENsentinel_abc-123";
const LINK = `https://dinner.example.test/join/${TOKEN}`;

type Answers = { email?: string; password?: string; link?: string; name?: string };

/** Scripted answers, keyed by what each prompt asks for. */
function scriptedIo(answers: Answers = {}) {
  const { email = EMAIL, password = PASSWORD, link = LINK, name = "" } = answers;
  const said: string[] = [];
  const warned: string[] = [];
  const asked: string[] = [];
  const io: SetupIo = {
    ask: vi.fn(async (question: string) => {
      asked.push(question);
      if (/email/i.test(question)) return email;
      if (/link/i.test(question)) return link;
      if (/name/i.test(question)) return name;
      throw new Error(`unexpected question: ${question}`);
    }),
    askSecret: vi.fn(async (question: string) => {
      asked.push(question);
      return password;
    }),
    say: (line) => said.push(line),
    warn: (line) => warned.push(line),
  };
  return { io, said, warned, asked, printed: () => [...said, ...warned].join("\n") };
}

/** A client whose `request_assistant_membership` answers `outcome`. */
function fakeClient(outcome: { error?: { code: string; message: string }; throws?: boolean } = {}) {
  const rpc = vi.fn(async () => {
    if (outcome.throws) throw new Error(`boom ${TOKEN} ${PASSWORD}`);
    return outcome.error
      ? { data: null, error: outcome.error }
      : { data: "request-1", error: null };
  });
  const stopAutoRefresh = vi.fn(async () => {});
  const client = { rpc, auth: { stopAutoRefresh } } as unknown as DbClient;
  return { client, rpc, stopAutoRefresh };
}

function setup(answers: Answers = {}, client = fakeClient(), store: SecretStore = new MemoryStore()) {
  const io = scriptedIo(answers);
  const connect = vi.fn(async () => client.client);
  return { ...io, connect, store, client, run: () => runSetup(io.io, { store, connect }) };
}

function expectNoSecrets(printed: string) {
  expect(printed).not.toContain(PASSWORD);
  expect(printed).not.toContain(TOKEN);
}

describe("inviteTokenFromLink", () => {
  it.each([
    [LINK, TOKEN],
    [`${LINK}/`, TOKEN],
    [`  ${LINK}  `, TOKEN],
    [`${LINK}?utm=x#frag`, TOKEN],
    [`http://localhost:3000/join/${TOKEN}`, TOKEN],
    [TOKEN, TOKEN],
  ])("takes the token from %s", (link, token) => {
    expect(inviteTokenFromLink(link)).toBe(token);
  });

  it.each(["", "   ", "https://x.test/join/", "https://x.test/join/../etc", "not a token!"])(
    "refuses %j",
    (link) => {
      expect(inviteTokenFromLink(link)).toBeNull();
    },
  );
});

describe("runSetup", () => {
  it("stores the sign-in, asks to join, and says who must approve", async () => {
    const s = setup({ name: "  Robo (desk)  " });

    expect(await s.run()).toBe(0);

    expect(await s.store.get("email")).toBe(EMAIL);
    expect(await s.store.get("password")).toBe(PASSWORD);
    expect(s.client.rpc).toHaveBeenCalledWith("request_assistant_membership", {
      p_token: TOKEN,
      p_display_name: "Robo (desk)",
    });
    expect(s.said).toContain(
      "Ask the household owner to approve 'Robo (desk)' on the Household page.",
    );
    expect(s.warned).toEqual([]);
    expectNoSecrets(s.printed());
  });

  it("asks for the password as a secret, and nothing else", async () => {
    const s = setup();
    await s.run();

    expect(s.io.askSecret).toHaveBeenCalledTimes(1);
    expect(vi.mocked(s.io.askSecret).mock.calls[0][0]).toMatch(/password/i);
    expect(s.asked.filter((q) => /password/i.test(q))).toHaveLength(1);
  });

  it("defaults the display name to Claude (laptop)", async () => {
    const s = setup({ name: "   " });
    await s.run();

    expect(s.asked.some((q) => q.includes("Claude (laptop)"))).toBe(true);
    expect(s.client.rpc).toHaveBeenCalledWith("request_assistant_membership", {
      p_token: TOKEN,
      p_display_name: "Claude (laptop)",
    });
  });

  it("trims the email", async () => {
    const s = setup({ email: `  ${EMAIL} ` });
    await s.run();

    expect(await s.store.get("email")).toBe(EMAIL);
  });

  it("drops a session left by an earlier setup, so it signs in as this account", async () => {
    const store = new MemoryStore();
    await store.set("session", "an old account's session");
    const s = setup({}, fakeClient(), store);

    await s.run();

    expect(await store.get("session")).toBeNull();
  });

  it("stores the sign-in before it connects", async () => {
    const store = new MemoryStore();
    const s = setup({}, fakeClient(), store);
    s.connect.mockImplementation(async () => {
      expect(await store.get("password")).toBe(PASSWORD);
      return s.client.client;
    });

    expect(await s.run()).toBe(0);
  });

  it("stops the client's refresh timer, so the command can exit", async () => {
    const s = setup();
    await s.run();

    expect(s.client.stopAutoRefresh).toHaveBeenCalled();
  });

  describe("refuses bad input before touching the Keychain or the app", () => {
    it.each([
      ["a blank email", { email: "  " }, "email"],
      ["a blank password", { password: "" }, "password"],
    ])("%s", async (_case, answers, word) => {
      const store = new MemoryStore();
      const set = vi.spyOn(store, "set");
      const s = setup(answers, fakeClient(), store);

      expect(await s.run()).toBe(1);

      expect(s.warned.join(" ").toLowerCase()).toContain(word);
      expect(set).not.toHaveBeenCalled();
      expect(s.connect).not.toHaveBeenCalled();
    });

    it.each(["https://x.test/join/", "not a token!", ""])("the invite link %j", async (link) => {
      const store = new MemoryStore();
      const set = vi.spyOn(store, "set");
      const s = setup({ link }, fakeClient(), store);

      expect(await s.run()).toBe(1);

      expect(s.warned).toEqual([BAD_LINK]);
      expect(set).not.toHaveBeenCalled();
      expect(s.connect).not.toHaveBeenCalled();
    });

    it.each([
      ["61 characters", "x".repeat(61)],
      ["61 characters after trimming", ` ${"é".repeat(61)} `],
    ])("a display name of %s", async (_case, name) => {
      const s = setup({ name });

      expect(await s.run()).toBe(1);

      expect(s.warned).toEqual([BAD_NAME]);
      expect(s.connect).not.toHaveBeenCalled();
      expect(s.client.rpc).not.toHaveBeenCalled();
    });

    it("counts characters, not UTF-16 units, as Postgres does", async () => {
      const name = "🍲".repeat(60);
      const s = setup({ name });

      expect(await s.run()).toBe(0);
      expect(s.client.rpc).toHaveBeenCalledWith("request_assistant_membership", {
        p_token: TOKEN,
        p_display_name: name,
      });
    });
  });

  describe("maps the request's errors by SQLSTATE", () => {
    it.each([
      ["22023", "request_assistant_membership: invalid token", BAD_INVITE],
      ["22023", "consume_invite: invite expired", BAD_INVITE],
      ["22023", "consume_invite: invite already used", BAD_INVITE],
      ["42501", "request_assistant_membership: not an assistant account", NOT_AN_ASSISTANT],
      ["28000", "request_assistant_membership: not authenticated", REQUEST_FAILED],
      ["XX000", `internal ${TOKEN}`, REQUEST_FAILED],
    ])("%s (%s)", async (code, message, expected) => {
      const s = setup({}, fakeClient({ error: { code, message } }));

      expect(await s.run()).toBe(1);

      expect(s.warned).toEqual([expected]);
      expect(s.said).toEqual([]);
      expect(s.printed()).not.toContain(message);
    });

    // A rerun by an approved assistant (a new password, a lost session) always
    // ends here: its sign-in is saved, so this is not a failure.
    it.each([
      ["a request is already pending"],
      ["user already belongs to a household"],
    ])("23505 (%s): says the sign-in is saved and what to do, and exits 0", async (reason) => {
      const store = new MemoryStore();
      const message = `request_assistant_membership: ${reason}`;
      const s = setup({}, fakeClient({ error: { code: "23505", message } }), store);

      expect(await s.run()).toBe(0);

      expect(s.said).toEqual([ALREADY_REQUESTED]);
      expect(s.warned).toEqual([]);
      expect(await store.get("password")).toBe(PASSWORD);
      expect(s.client.stopAutoRefresh).toHaveBeenCalled();
      expect(s.printed()).not.toContain(message);
    });

    it("has the brief's copy", () => {
      expect(BAD_INVITE).toBe(
        "That invite link is invalid, expired, used, or not an assistant invite. Ask the owner for a new 'Connect an assistant' link.",
      );
      expect(ALREADY_REQUESTED).toBe(
        "This assistant already belongs to a household or has a request waiting. Its sign-in is saved. If the owner has approved it, restart your MCP client; otherwise ask them to approve it on the Household page.",
      );
      expect(NOT_AN_ASSISTANT).toBe("This account isn't marked as an assistant. See the runbook.");
    });

    it("a request that throws", async () => {
      const s = setup({}, fakeClient({ throws: true }));

      expect(await s.run()).toBe(1);

      expect(s.warned).toEqual([REQUEST_FAILED]);
      expectNoSecrets(s.printed());
    });
  });

  describe("when the input ends before every answer is in", () => {
    it.each([/email/i, /password/i, /link/i, /name/i])(
      "at the %s prompt: stops with exit 1, says so, and stores nothing",
      async (prompt) => {
        const store = new MemoryStore();
        const set = vi.spyOn(store, "set");
        const del = vi.spyOn(store, "delete");
        const s = setup({}, fakeClient(), store);
        const ended = new Error("input ended");
        const ask = s.io.ask;
        const askSecret = s.io.askSecret;
        s.io.ask = vi.fn(async (q: string) => (prompt.test(q) ? Promise.reject(ended) : ask(q)));
        s.io.askSecret = vi.fn(async (q: string) =>
          prompt.test(q) ? Promise.reject(ended) : askSecret(q),
        );

        expect(await s.run()).toBe(1);

        expect(s.warned).toEqual([INPUT_ENDED]);
        expect(s.said).toEqual([]);
        expect(set).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
        expect(s.connect).not.toHaveBeenCalled();
      },
    );

    it("has copy that says nothing was saved", () => {
      expect(INPUT_ENDED).toBe(
        "Setup stopped: the input ended before every question was answered. Nothing was saved; run setup again in a terminal.",
      );
    });
  });

  describe("maps sign-in failures", () => {
    it.each([
      ["a refused sign-in", new SetupRequiredError("The assistant's sign-in was refused; run setup again"), SIGN_IN_REFUSED],
      ["a Keychain failure", new KeychainError("Keychain unavailable"), KEYCHAIN_FAILED],
      ["an outage", new ServiceUnavailableError("Can't reach Dinner & Groceries right now; try again shortly"), "Can't reach Dinner & Groceries right now; try again shortly"],
      ["anything else", new Error(`raw ${PASSWORD}`), REQUEST_FAILED],
    ])("%s", async (_case, error, expected) => {
      const s = setup();
      s.connect.mockRejectedValue(error);

      expect(await s.run()).toBe(1);

      expect(s.warned).toEqual([expected]);
      expect(s.client.rpc).not.toHaveBeenCalled();
      expectNoSecrets(s.printed());
    });
  });

  describe("a Keychain that can't be written", () => {
    it("says to run setup again once it's unlocked, and echoes nothing", async () => {
      const store = new MemoryStore();
      vi.spyOn(store, "set").mockRejectedValue(new KeychainError("Keychain unavailable"));
      const s = setup({}, fakeClient(), store);

      expect(await s.run()).toBe(1);

      expect(s.warned).toEqual([KEYCHAIN_FAILED]);
      expect(KEYCHAIN_FAILED).toMatch(/run setup/i);
      expect(KEYCHAIN_FAILED).toContain("docs/runbooks/mcp-companion.md");
      expect(s.connect).not.toHaveBeenCalled();
      expectNoSecrets(s.printed());
    });

    it("treats a failing delete of the old session the same way", async () => {
      const store = new MemoryStore();
      vi.spyOn(store, "delete").mockRejectedValue(new KeychainError("Keychain unavailable"));
      const s = setup({}, fakeClient(), store);

      expect(await s.run()).toBe(1);
      expect(s.warned).toEqual([KEYCHAIN_FAILED]);
    });
  });
});
