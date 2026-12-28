import assert from "node:assert/strict";
import test from "node:test";

import { FILL, NO_CORE, close, ledger, pick, ref, row, rub } from "./builders.process.test.ts";
import { runLedgerMutation } from "./entry.ts";
import { args, fin, runCases, sel, type Case, c } from "./harness.process.test.ts";
import { closestMatch } from "./log-refusals.ts";

// The `log` calls the engine took over last: argparse refusals, `--run-id` on a row that stores
// none, plain `--ref` labels, friction values Python corrects and punctuation in a note.
const run = (id: string): string[] => ["--run-id", id];
const full = fin({ role: "implementer" }, ...ref(), ...run("turn-1"));
const plain = ["item 1", "feat/x", "fix(x): y", "item(2)", "owner/repo/pull/3", "Agent:x y"];

const cases: Case[] = [
  c("friction invalid surface before any write", [
    [
      "log",
      "--event",
      "friction",
      "--repo-dir",
      ".",
      "--category",
      "tooling",
      "--severity",
      "P2",
      "--note",
      "water",
      "--surface",
      "cli",
    ],
  ]),
  c("unknown option before any write", [
    [
      "log",
      "--provider",
      "claude",
      "--model",
      "claude-opus-5-5",
      "--effort",
      "high",
      "--role",
      "implementer",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--ref",
      "sample-pruning",
      "--nope",
    ],
  ]),
  // argparse refusals, checked value by value
  ...[
    ["--risk", "extreme"],
    ["--complexity", "huge"],
    ["--surface", "zzzzzzzzz"],
    ["--outcome", "zzzzzzzzzzzz"],
    ["--failure-class", "zzz"],
    ["--role", "zzz"],
    ["--event", "zzz"],
    ["--phase", "zzz"],
    ["--failure-stage", "zzz"],
  ].map(([flag = "", value = ""]) => c(`refuses ${flag} ${value}`, [["log", flag, value]])),
  c("refuses after a full attempt", [fin({}, "--failure-class", "zzz")]),
  c("refuses text for --findings", [fin({ findings: "two" })]),
  c("refuses text for --unflagged", [["log", "--unflagged=none"]]),
  c("refuses the first bad value", [["log", "--findings", "x", "--role", "zzz"]]),

  // --run-id on a row that stores none
  c("complete with a run id is refused", [full]),
  c("complete with a run id and a failure class", [
    fin({ outcome: "failed" }, ...run("t1"), "--failure-class", "infra"),
  ]),
  c("complete with a run id and --effective", [full.concat("--effective", "claude:opus@high")]),
  c("complete with a run id after its select", [pick(), close({}, ...run("t1"))]),
  c("complete with an invalid run id", [fin({}, ...run("a b"))]),
  c("complete with a run id over a ledger", [close({}, ...run("t1"))], ledger(row({}))),
  c("select by a reviewer with an invalid run id", [sel({}, ...run("a b"))]),
  c("a handback with a run id", [fin({ outcome: "incomplete" }, ...run("t1"))], { defers: true }),

  // plain labels
  ...plain.flatMap((name): Case[] => [
    c(`select then complete ${JSON.stringify(name)}`, [
      sel({}, "--ref", name),
      fin(NO_CORE, "--ref", name),
    ]),
    c(`friction ${JSON.stringify(name)}`, [rub({ ref: name })]),
    c(`implementer select ${JSON.stringify(name)}`, [args(FILL, "--ref", name)]),
  ]),
  c("complete a select stored under the typed spelling", [fin(NO_CORE, "--ref", "feat/x")], {
    ...ledger(row({ ref: "feat/x" })),
  }),
  c(
    "complete a select stored under the clean label with no identity",
    [fin(NO_CORE, "--ref", "feat/x")],
    ledger(row({ ref: "feat-x" })),
  ),
  ...["pr 12", "PR#12", "http:-x", "ab#c", "/tmp/x y", " padded ", "a".repeat(64), "(12)"].map(
    (name) =>
      c(`${JSON.stringify(name)} stays with Python`, [sel({}, "--ref", name)], {
        defers: true,
      }),
  ),
  c("a revert keeps the narrow refs", [["log", "--event", "revert", "--ref", "a b"]], {
    defers: true,
  }),

  // friction values Python corrects
  ...["instructions", "Instructions", "TOOL-ECONOMY"].map((category) =>
    c(`friction --category ${category}`, [rub({ category })]),
  ),
  ...["tooling", "navigate", "zzz", "agents"].map((category) =>
    c(`friction --category ${category}`, [rub({ category })]),
  ),
  c("friction with an unknown category and no severity", [
    rub({ category: "zzz", severity: null }),
  ]),
  c("friction severity with a configured scale", [rub({ severity: "high" })], {
    home: {
      "assets.yaml": "preferences:\n  severity_scale: {P0: a, P1: b, P2: c, P3: d, P4: e}\n",
    },
  }),
  c("friction with both values wrong", [rub({ category: "nope nope", severity: "urgent" })]),

  // punctuation in a note
  ...[
    "one \u2014 two",
    "a \u2192 b \u00b1 c",
    "\u201cquoted\u201d \u2026",
    "\u2014".repeat(200),
  ].map((note) => c(`friction note ${JSON.stringify(note.slice(0, 20))}`, [rub({ note })])),
  c("friction note with a path and a dash", [rub({ note: "see /a/b\u2014c and token: x\u2014y" })]),
  ...["half \u00bd", "\u2460 one", "no\u00a0break", "\ud83d\ude00", "bad \ufffd"].map((note) =>
    c(`friction note ${JSON.stringify(note)} stays with Python`, [rub({ note })], {
      defers: true,
    }),
  ),
  c("a ref with punctuation stays with Python", [rub({ ref: "a\u2014b" })], { defers: true }),
];

await runCases(cases);

await test("defers name their reason", () => {
  const env = { cwd: "/", assetsPath: "/nonexistent/assets.yaml", env: {}, skillVersion: "1.0.0" };
  const reason = (...argv: string[]): string => {
    const result = runLedgerMutation("log", argv, env);
    return result.status === "defer" ? result.reason : "handled";
  };
  assert.equal(reason("--outcome", "okk"), "argparse suggests a command with the script path");
  assert.equal(reason("--ref", "pr 12"), "--ref needs Python");
  assert.equal(reason("--outcome", "incomplete", "--run-id", "t1"), "invalid choice");
});

await test("closestMatch agrees with difflib", () => {
  const choices = ["navigation", "agents-md", "tool-economy", "instructions"];
  assert.equal(closestMatch("agent", choices), "agents-md");
  assert.equal(closestMatch("zzzz", choices), undefined);
  assert.equal(closestMatch("instruction", choices), "instructions");
});
