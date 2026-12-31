import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { putFile } from "../../../tooling/test-fixtures/lock-files.fixture.ts";
import { ledger, NO_CORE, ref, row } from "./builders.process.test.ts";
import { writeOnce } from "./common.ts";
import { args, c, d, fin, runCases, rx, tree, type Case } from "./harness.process.test.ts";
import { handbackSelection } from "./log-handback-select.ts";

const turn = ["--run-id", "turn-1"];
const effective = ["--effective", "claude:claude-opus-5-5@high"];
const select = args(
  { provider: "claude", model: "claude-opus-5-5", effort: "high" },
  ...ref(),
  ...turn,
);
const handback = (outcome: string): string[] =>
  fin({ ...NO_CORE, role: "implementer", outcome }, ...ref(), ...turn, ...effective);
const cases: Case[] = [
  ...["incomplete", "blocked-design"].map((outcome) =>
    c(`handback ${outcome} follows the implementer selection`, [select, handback(outcome)], {
      has: rx`"event":"complete"[^\n]*"run_id":"turn-1"`,
    }),
  ),
  c(
    "handback infers the effective rung from its recent selection",
    [select, fin({ ...NO_CORE, role: "implementer", outcome: "incomplete" }, ...ref(), ...turn)],
    { has: rx`"effective":"claude:claude-opus-5-5@high","run_id":"turn-1"` },
  ),
  d("handback with missing receipt inputs defers without writes", [fin({ outcome: "incomplete" })]),
  d(
    "ambiguous receipts leave the whole tree unchanged",
    [handback("incomplete")],
    ledger(
      row({ role: "implementer", run_id: "turn-1" }),
      row({ role: "implementer", run_id: "turn-2" }),
    ),
  ),
  d(
    "a mismatched run defers untouched",
    [handback("incomplete")],
    ledger(row({ role: "implementer", run_id: "turn-2" })),
  ),
  d(
    "an age at millisecond precision defers untouched",
    [fin({ ...NO_CORE, role: "implementer", outcome: "incomplete" }, ...ref(), ...turn)],
    ledger(row({ role: "implementer", run_id: "turn-1", ts: "2026-01-01T00:05:00+00:00" })),
  ),
  d(
    "an invalid effective rung defers untouched",
    [
      fin(
        { ...NO_CORE, role: "implementer", outcome: "incomplete" },
        ...ref(),
        ...turn,
        "--effective",
        "invalid",
      ),
    ],
    ledger(row({ role: "implementer", run_id: "turn-1" })),
  ),
  d("unsafe sidecars defer untouched", [handback("incomplete")], {
    ...ledger(row({ role: "implementer", run_id: "turn-1" })),
    setup: (box) => symlinkSync("missing", join(box.home, "ledger.jsonl.write.lock.sqlite-wal")),
  }),
];
await runCases(cases);

await test("a racing ledger change defers under the lock without a domain write", () => {
  const base = mkdtempSync(join(tmpdir(), "handback-race-"));
  const checkout = join(base, "checkout");
  const home = join(base, "home");
  mkdirSync(checkout);
  mkdirSync(home);
  const real = join(home, "ledger.jsonl");
  writeFileSync(real, row({ role: "implementer", run_id: "turn-1" }));
  putFile(real + ".write.lock.sqlite", "");
  const target = { ledger: real, real, rotateAt: 0, check: () => undefined };
  const where = { cwd: checkout, env: {} };
  const { check } = handbackSelection(
    target,
    { root: where, input: where },
    { repo: "r", ref: "item-1", run: "turn-1", outcome: "incomplete" },
  );
  let calls = 0;
  let afterRace: ReturnType<typeof tree> = {};
  const raced = (): boolean => {
    const result = check();
    if (++calls === 1) {
      writeFileSync(real, row({ role: "implementer", run_id: "other" }), { flag: "a" });
      afterRace = tree(base);
    }
    return result;
  };
  try {
    const env = {
      cwd: checkout,
      assetsPath: "",
      env: { AO_HOST_ID: "0123456789abcdef0123456789abcdef" },
      skillVersion: "1.0.0",
    };
    assert.throws(
      () => writeOnce(target, () => "unexpected\n", env, raced),
      rx`handback ledger changed`,
    );
    assert.equal(calls, 1);
    assert.deepEqual(tree(base), afterRace);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
