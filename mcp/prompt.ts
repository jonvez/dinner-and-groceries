/**
 * Terminal prompts for the setup command, with a secret prompt that echoes
 * nothing.
 *
 * In a terminal, readline puts the input in raw mode and echoes each keypress
 * itself, to its `output`. So `output` here is a gate in front of the real one:
 * while a secret is typed the gate is shut and the echo goes nowhere. The
 * terminal's own echo is off in raw mode, so nothing else shows the keys. Only
 * public readline and stream APIs are used.
 *
 * History is off. Otherwise the up arrow at the next prompt would recall the
 * secret and print it.
 */
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

export type Prompter = {
  ask(question: string): Promise<string>;
  askSecret(question: string): Promise<string>;
  close(): void;
};

export type PrompterOptions = {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  /** Whether `input` is a terminal; readline only echoes keys if it is. */
  terminal: boolean;
  /** Ctrl-C at a prompt; the prompter is closed (raw mode off) first. */
  onInterrupt?: () => void;
};

export function createPrompter(options: PrompterOptions): Prompter {
  const { input, output, terminal, onInterrupt } = options;
  let muted = false;

  const gate = new Writable({
    write(chunk, encoding, done) {
      if (!muted) output.write(chunk, encoding);
      done();
    },
  });
  // readline wraps and redraws long lines by the terminal's width.
  Object.defineProperty(gate, "columns", {
    get: () => (output as { columns?: number }).columns,
  });
  output.on?.("resize", () => gate.emit("resize"));

  const rl = createInterface({ input, output: gate, terminal, historySize: 0 });
  rl.on("SIGINT", () => {
    rl.close();
    output.write("\n");
    onInterrupt?.();
  });

  return {
    ask: (question) => rl.question(question),
    async askSecret(question) {
      output.write(question);
      muted = true;
      try {
        return await rl.question("");
      } finally {
        muted = false;
        // readline's own line break went through the shut gate.
        output.write("\n");
      }
    },
    close: () => rl.close(),
  };
}
