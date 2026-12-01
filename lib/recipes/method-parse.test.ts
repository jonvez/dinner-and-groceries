import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { countSteps, parseMethod, parseSpans, serializeMethod } from "./method-parse";

describe("parseMethod", () => {
  it("groups steps into phases and numbers them across the whole method", () => {
    const phases = parseMethod(
      [
        "## Start the pork",
        "1. Cube the pork.",
        "2. Into the pot.",
        "",
        "## While it simmers",
        "Prep what comes later.",
        "1. Dice the onion.",
      ].join("\n"),
    );

    expect(phases.map((p) => p.title)).toEqual(["Start the pork", "While it simmers"]);
    expect(phases[1].intro).toEqual(["Prep what comes later."]);
    // The author restarted at "1."; the cook sees one continuous count.
    expect(phases.flatMap((p) => p.steps.map((s) => [s.n, s.body]))).toEqual([
      [1, "Cube the pork."],
      [2, "Into the pot."],
      [3, "Dice the onion."],
    ]);
    expect(countSteps(phases)).toBe(3);
  });

  it("attaches bullets to the step above, or to the phase when it has no step yet", () => {
    const [phase] = parseMethod(
      ["## Leftovers", "- Store the rice separately.", "1. Reheat.", "- Add fresh lime."].join(
        "\n",
      ),
    );

    expect(phase.intro).toEqual(["Store the rice separately."]);
    expect(phase.steps[0].notes).toEqual(["Add fresh lime."]);
  });

  it("puts steps before any heading into an untitled phase", () => {
    const phases = parseMethod("1. Boil water.\n2. Add pasta.");
    expect(phases).toHaveLength(1);
    expect(phases[0].title).toBe("");
    expect(countSteps(phases)).toBe(2);
  });

  it("returns no phases for blank text", () => {
    expect(parseMethod("  \n\n")).toEqual([]);
  });

  it("keeps an interior carriage return inside a step or note (parity with the SQL backfill)", () => {
    const [phase] = parseMethod("1. Sear\rthen flip.\n- Hot\rpan.");
    expect(phase.intro).toEqual([]);
    expect(phase.steps).toEqual([{ n: 1, body: "Sear\rthen flip.", notes: ["Hot\rpan."] }]);
  });
});

/**
 * ReDoS guard (the bug class of #176). Step bodies are stored text that any
 * household member can write, parsed on save and rendered (SSR) on every view,
 * so a quadratic regex here stalls the shared Node process for every
 * household. Each input is ~200k pathological chars; a linear regex handles it
 * in a few ms, a quadratic one takes many seconds.
 */
describe("method parsing is linear on hostile input", () => {
  const N = 200_000;
  const LIMIT_MS = 50;
  function timeMs(fn: () => unknown): number {
    const start = performance.now();
    fn();
    return performance.now() - start;
  }

  it("parseSpans: a long run of '['", () => {
    const text = "[".repeat(N);
    expect(timeMs(() => parseSpans(text))).toBeLessThan(LIMIT_MS);
  });

  it("parseMethod: a step marker, a long run of spaces, then an interior CR", () => {
    const text = `1. ${" ".repeat(N)}x\ry`;
    expect(timeMs(() => parseMethod(text))).toBeLessThan(LIMIT_MS);
  });

  it("parseMethod: a note marker, a long run of spaces, then an interior CR", () => {
    const text = `- ${" ".repeat(N)}x\ry`;
    expect(timeMs(() => parseMethod(text))).toBeLessThan(LIMIT_MS);
  });
});

describe("parseSpans", () => {
  it("splits ingredient chips and emphasis out of plain text", () => {
    expect(parseSpans("Add [[2 cups broth]], then **skim**.")).toEqual([
      { kind: "text", text: "Add " },
      { kind: "ingredient", text: "2 cups broth" },
      { kind: "text", text: ", then " },
      { kind: "strong", text: "skim" },
      { kind: "text", text: "." },
    ]);
  });

  it("does not make a chip of text containing '['", () => {
    expect(parseSpans("[[[[a]]")).toEqual([
      { kind: "text", text: "[[" },
      { kind: "ingredient", text: "a" },
    ]);
  });

  it("leaves markup-looking text alone (it is rendered as text, never HTML)", () => {
    expect(parseSpans("<img src=x onerror=alert(1)>")).toEqual([
      { kind: "text", text: "<img src=x onerror=alert(1)>" },
    ]);
  });
});

describe("serializeMethod", () => {
  it("writes headers, intro, steps numbered across the method, and notes", () => {
    const text = serializeMethod([
      { title: "", intro: ["Read it all first."], steps: [{ body: "Boil water.", notes: [] }] },
      {
        title: "While it simmers",
        intro: ["Prep what comes later."],
        steps: [
          { body: "Dice [[½ onion]].", notes: ["**Fine** dice.", "Keep covered."] },
          { body: "Juice the limes.", notes: [] },
        ],
      },
      { title: "Leftovers", intro: [], steps: [] },
    ]);

    expect(text).toBe(
      [
        "Read it all first.",
        "1. Boil water.",
        "",
        "## While it simmers",
        "Prep what comes later.",
        "2. Dice [[½ onion]].",
        "- **Fine** dice.",
        "- Keep covered.",
        "3. Juice the limes.",
        "",
        "## Leftovers",
      ].join("\n"),
    );
  });

  it("writes nothing for an empty method", () => {
    expect(serializeMethod([])).toBe("");
  });

  it("escapes, as a bullet, an intro line that would reparse as a header, step or note", () => {
    const intro = ["## not a heading", "2. not a step", "- not a bullet", "* nor this"];
    const phases = [{ title: "", intro, steps: [] }];

    expect(serializeMethod(phases)).toBe(
      ["- ## not a heading", "- 2. not a step", "- - not a bullet", "- * nor this"].join("\n"),
    );
    expect(parseMethod(serializeMethod(phases))).toEqual(phases);
  });

  it("leaves look-alikes and inline markup unescaped", () => {
    const intro = ["##tight", "##", "1.5 hours total", "3) paren", "-5°F", "**y** first", "[[x]]"];

    expect(serializeMethod([{ title: "", intro, steps: [] }])).toBe(intro.join("\n"));
  });

  it("needs no escaping for step bodies and notes that start with a marker", () => {
    const phases = parseMethod("## ## A\n1. ## B\n- - C\n- 1. D\n2. - E\n3. 4. F");

    expect(parseMethod(serializeMethod(phases))).toEqual(phases);
  });

  it("moves an intro line written after a step back above it, with the same meaning", () => {
    const phases = parseMethod("1. Boil.\nA plain line after a step.");

    expect(serializeMethod(phases)).toBe("A plain line after a step.\n1. Boil.");
    expect(parseMethod(serializeMethod(phases))).toEqual(phases);
  });

  it.each(["cilantro-lime-soup.md", "no-boil-baked-rigatoni.md", "edge-cases.md"])(
    "round-trips the %s fixture",
    (file) => {
      const phases = parseMethod(
        readFileSync(path.join(__dirname, "fixtures/methods", file), "utf8"),
      );

      expect(phases.length).toBeGreaterThan(0);
      expect(parseMethod(serializeMethod(phases))).toEqual(phases);
    },
  );
});

/**
 * Round-trip property over generated method text. Deterministic: a seeded PRNG,
 * so a failure reproduces from the seed and case number in its message.
 */
describe("serializeMethod round-trip property", () => {
  const SEED = 297;
  const CASES = 200;

  function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Line openers: every marker the parser knows, plus near misses.
  const PREFIXES = [
    "", "", "", "## ", "1. ", "12. ", "- ", "* ", "##", "## \t", "1.", "1.\t", "3) ", "-", "*",
    "-\t", "* ", "1.\r", "-\r",
  ];
  const WORDS = [
    "Stir.", "Rest", "[[x]]", "**y**", "[[2 cups broth]]", "##", "1.", "-", "*", "## ", "1. ",
    "- ", "* ", "½", "a\rb", "🍅",
  ];
  const PADDING = ["", "", "", " ", "   ", "\t", "\r", " "];

  function generator(random: () => number) {
    const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)];
    const many = <T>(max: number, make: () => T) =>
      Array.from({ length: Math.floor(random() * (max + 1)) }, make);
    // Stacked prefixes ("- ## 1. x") are what make intro lines need escaping.
    const content = () =>
      many(2, () => pick(PREFIXES)).join("") + many(3, () => pick(WORDS)).join(pick([" ", ""]));
    const line = (opener: string) => pick(PADDING) + opener + content() + pick(PADDING);
    const intro = () => line(pick(["", "- ", "* "]));
    const step = () => [
      line(`${Math.floor(random() * 30)}. `),
      // Notes, and now and then a plain or blank line between steps.
      ...many(3, () => line(pick(["- ", "* ", "- ", "", ""]))),
    ];
    const phase = (titled: boolean) => [
      ...(titled ? [line("## ")] : []),
      ...many(3, intro),
      ...many(3, step).flat(),
    ];
    return () =>
      [
        ...(random() < 0.5 ? phase(false) : []),
        ...many(4, () => phase(true)).flat(),
      ].join("\n");
  }

  it(`parse(serialize(parse(src))) equals parse(src) for ${CASES} generated methods`, () => {
    const nextSource = generator(mulberry32(SEED));
    // Guards against a generator too tame to test anything.
    const seen = { header: 0, step: 0, bullet: 0, titled: 0, untitled: 0, steps: 0, notes: 0 };

    for (let i = 0; i < CASES; i += 1) {
      const source = nextSource();
      const parsed = parseMethod(source);

      expect(
        parseMethod(serializeMethod(parsed)),
        `seed ${SEED}, case ${i}, source ${JSON.stringify(source)}`,
      ).toEqual(parsed);

      for (const phase of parsed) {
        seen[phase.title === "" ? "untitled" : "titled"] += 1;
        seen.steps += phase.steps.length;
        seen.notes += phase.steps.reduce((sum, s) => sum + s.notes.length, 0);
        for (const text of phase.intro) {
          if (/^## /.test(text)) seen.header += 1;
          if (/^\d+\.\s/.test(text)) seen.step += 1;
          if (/^[-*]\s/.test(text)) seen.bullet += 1;
        }
      }
    }

    for (const [shape, count] of Object.entries(seen)) {
      expect(count, `seed ${SEED} never generated: ${shape}`).toBeGreaterThan(10);
    }
  });
});
