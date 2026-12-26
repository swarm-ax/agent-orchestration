import assert from "node:assert/strict";
import test from "node:test";

import { parseYaml } from "./yaml.ts";

// Numerals in a key, quoted strings, a word and a comment, next to unquoted numbers.
const document =
  "mode: on # release-٠\ndelay: ٥\n" +
  'other: {"٥": "release-٠", "5": "release-0", label: build٥, quoted: "٥", zero: -0}\n';

const other = (zero: number) =>
  new Map<string, unknown>([
    ["٥", "release-٠"],
    ["5", "release-0"],
    ["label", "build٥"],
    ["quoted", "٥"],
    ["zero", zero],
  ]);

await test("by default only ASCII numerals are numbers and -0 keeps its sign", () => {
  assert.deepEqual(
    parseYaml(document),
    new Map<string, unknown>([
      ["mode", "on"],
      ["delay", "٥"],
      ["other", other(-0)],
    ]),
  );
});

await test("pythonNumerals reads only unquoted numbers as Python does", () => {
  const read = (text: string) => parseYaml(text, { pythonNumerals: true });
  assert.deepEqual(
    read(document),
    new Map<string, unknown>([
      ["mode", "on"],
      ["delay", 5],
      ["other", other(0)],
    ]),
  );
  // Block lists, flow lists and nested block maps all reach the same scalars.
  assert.deepEqual(read("- ٥\n- [-0, ١.٥, -00]\n- a: -٠\n  b:\n    c: １２\n"), [
    5,
    [0, 1.5, 0],
    new Map<string, unknown>([
      ["a", 0],
      ["b", new Map([["c", 12]])],
    ]),
  ]);
  assert.ok(Object.is(read("-0.0"), -0));
});

void test("bounds nested flow and block YAML before descending", () => {
  const flow = "[".repeat(1000) + "0" + "]".repeat(1000);
  const block = Array.from({ length: 150 }, (_, level) => " ".repeat(level) + "x:").join("\n");
  assert.throws(() => parseYaml("extension: " + flow), new RangeError("YAML nesting is too deep"));
  assert.throws(() => parseYaml(block), new RangeError("YAML nesting is too deep"));
  assert.deepEqual(parseYaml("extension: [[0]]"), new Map([["extension", [[0]]]]));
});
