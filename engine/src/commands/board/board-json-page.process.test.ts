import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { blake2b8Hex } from "./blake2b8.ts";
import { board, runCases } from "./harness.process.test.ts";

function pyBlake2b8(inputs: readonly string[]): string[] {
  const res = spawnSync(
    "python3",
    [
      "-c",
      [
        "import hashlib, json, sys",
        "vals = json.loads(sys.stdin.read())",
        "print(json.dumps([hashlib.blake2b(v.encode('utf-8'), digest_size=8).hexdigest() for v in vals]))",
      ].join("\n"),
    ],
    { input: JSON.stringify(inputs), encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout) as string[];
}

void test("blake2b8Hex matches Python hashlib.blake2b(..., digest_size=8)", () => {
  const inputs: readonly string[] = [
    "",
    "a",
    "abc",
    '["alpha","beta"]\n',
    "x".repeat(127),
    "x".repeat(128),
    "x".repeat(129),
    "x".repeat(300),
    '["café","日本語","🚀"]\n',
  ];
  const expected = pyBlake2b8(inputs);
  for (let i = 0; i < inputs.length; i++) {
    assert.equal(blake2b8Hex(inputs[i] ?? ""), expected[i], `mismatch at index ${i}`);
  }
});

const NOW = "2026-12-01T12:00:00Z";
const planMtime = Date.parse(NOW) / 1000;
const OWNED = (note: string): string =>
  [
    "Owner thread: owner-1",
    "",
    "## Current state",
    "",
    "| ID | Item | State | Needs owner | Note |",
    "| --- | --- | --- | --- | --- |",
    `| a1 | A | pending | no | ${note} |`,
    "",
  ].join("\n");

const skippedPlans = Object.fromEntries(
  Array.from({ length: 120 }, (_, i) => [
    `plans/bad-${String(i).padStart(3, "0")}-${"z".repeat(55)}.md`,
    "## Current state\n",
  ]),
);

await runCases([
  board("json multi-plan page truncates with blake2b cursor", ["--json", "--now", NOW], {
    home: {
      "plans/p1.md": OWNED("a".repeat(7_500)),
      "plans/p2.md": OWNED("b".repeat(7_500)),
      "plans/p3.md": OWNED("c".repeat(7_500)),
    },
    planMtime,
  }),
  board("json single oversized plan omits row without cursor", ["--json", "--now", NOW], {
    home: { "plans/wide.md": OWNED("x".repeat(17_000)) },
    planMtime,
  }),
  board("json first plan oversized with trailing plan emits cursor", ["--json", "--now", NOW], {
    home: {
      "plans/p1.md": OWNED("x".repeat(17_000)),
      "plans/p2.md": OWNED("ok"),
    },
    planMtime,
  }),
  board("json metadata over half budget omits metadata with warning", ["--json", "--now", NOW], {
    home: {
      "plans/p1.md": OWNED("ok"),
      ...skippedPlans,
    },
    planMtime,
  }),
]);
