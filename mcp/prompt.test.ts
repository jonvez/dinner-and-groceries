// @vitest-environment node
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import { InputClosedError, createPrompter } from "./prompt";
import type { Prompter } from "./prompt";

const SECRET = "hunter2-Sekret";
const UP_ARROW = "\x1b[A";

/** A terminal-mode prompter over in-memory streams, and what it has printed. */
function terminal() {
  const input = new PassThrough();
  const output = new PassThrough();
  let printed = "";
  output.on("data", (chunk: Buffer) => (printed += chunk.toString("utf8")));
  const prompter = createPrompter({ input, output, terminal: true });
  return { input, prompter, printed: () => printed };
}

/** Lets readline see a question before its answer is typed. */
const tick = () => new Promise((resolve) => setImmediate(resolve));

let open: Prompter | undefined;
afterEach(() => open?.close());

describe("createPrompter", () => {
  it("echoes an ordinary answer", async () => {
    const { input, prompter, printed } = terminal();
    open = prompter;

    const answer = prompter.ask("Email: ");
    await tick();
    input.write("a@b.test\r");

    expect(await answer).toBe("a@b.test");
    expect(printed()).toContain("Email: ");
    expect(printed()).toContain("a@b.test");
  });

  it("never echoes a secret, but shows its prompt", async () => {
    const { input, prompter, printed } = terminal();
    open = prompter;

    const answer = prompter.askSecret("Password: ");
    await tick();
    for (const char of SECRET) input.write(char);
    input.write("\r");

    expect(await answer).toBe(SECRET);
    expect(printed()).toContain("Password: ");
    expect(printed()).not.toContain(SECRET);
    expect(printed()).not.toContain(SECRET.slice(0, 3));
    expect(printed().endsWith("\n")).toBe(true);
  });

  it("echoes again after the secret", async () => {
    const { input, prompter, printed } = terminal();
    open = prompter;

    const secret = prompter.askSecret("Password: ");
    await tick();
    input.write(`${SECRET}\r`);
    await secret;
    const name = prompter.ask("Name: ");
    await tick();
    input.write("Robo\r");

    expect(await name).toBe("Robo");
    expect(printed()).toContain("Robo");
  });

  describe("when the input ends (EOF, or Ctrl-D)", () => {
    it("rejects the question waiting for an answer", async () => {
      const { input, prompter } = terminal();
      open = prompter;

      const answer = prompter.ask("Email: ");
      await tick();
      input.end();

      await expect(answer).rejects.toBeInstanceOf(InputClosedError);
    });

    it("rejects a secret question, and puts back the line break the mute swallowed", async () => {
      const { input, prompter, printed } = terminal();
      open = prompter;

      const answer = prompter.askSecret("Password: ");
      await tick();
      input.write("hunter");
      input.end();

      await expect(answer).rejects.toBeInstanceOf(InputClosedError);
      expect(printed().endsWith("Password: \n")).toBe(true);
      expect(printed()).not.toContain("hunter");
    });

    it("rejects a question asked after it ended", async () => {
      const { input, prompter } = terminal();
      open = prompter;
      input.end();
      await tick();

      await expect(prompter.ask("Invite link: ")).rejects.toBeInstanceOf(InputClosedError);
    });
  });

  it("keeps no history, so the up arrow can't bring the secret back", async () => {
    const { input, prompter, printed } = terminal();
    open = prompter;

    const secret = prompter.askSecret("Password: ");
    await tick();
    input.write(`${SECRET}\r`);
    await secret;
    const next = prompter.ask("Invite link: ");
    await tick();
    input.write(`${UP_ARROW}\r`);

    expect(await next).toBe("");
    expect(printed()).not.toContain(SECRET);
  });
});
