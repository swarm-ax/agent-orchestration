import assert from "node:assert/strict";
import test from "node:test";

import { comparable, type Run } from "./tree.ts";

const ID_A = "11111111111111111111111111111111";
const ID_B = "22222222222222222222222222222222";
const ID_C = "33333333333333333333333333333333";
const EXISTING_ID = "44444444444444444444444444444444";

function makeRun(args: string[], stdout: string, ledgerBody: string, input = ""): Run {
  const start = Date.parse("2026-12-28T00:00:00Z");
  return {
    outcome: { code: 0, stdout, stderr: "" },
    files: {
      "home/.config/agent-orchestration/ledger.jsonl": `file 600 ${ledgerBody}`,
    },
    ran: {
      start,
      exactStart: start,
      end: start + 1000,
      input: [input, ...args].join("\n"),
      args,
    },
  };
}

const SELECT_AUTO = [
  "select",
  "--role",
  "implementer",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--ref",
  "item-7",
  "--run-id",
  "auto",
];

void test("F4: select --run-id auto with consistent 1:1 ID binding compares equal", () => {
  const run1 = makeRun(
    SELECT_AUTO,
    `action: dispatch codex/gpt-6-2-sol @ high now; bind its run with orch.py dispatch-check --selection ${ID_A} ...\n`,
    `{"event":"select-receipt","run_id":"${ID_A}"}\n`,
  );
  const run2 = makeRun(
    SELECT_AUTO,
    `action: dispatch codex/gpt-6-2-sol @ high now; bind its run with orch.py dispatch-check --selection ${ID_B} ...\n`,
    `{"event":"select-receipt","run_id":"${ID_B}"}\n`,
  );
  assert.deepEqual(comparable(run1, true), comparable(run2, true));
});

void test("F4: select --run-id auto writing A and printing B does NOT equal writing C and printing C", () => {
  const mismatched = makeRun(
    SELECT_AUTO,
    `action: dispatch codex/gpt-6-2-sol @ high now; bind its run with orch.py dispatch-check --selection ${ID_B} ...\n`,
    `{"event":"select-receipt","run_id":"${ID_A}"}\n`,
  );
  const consistent = makeRun(
    SELECT_AUTO,
    `action: dispatch codex/gpt-6-2-sol @ high now; bind its run with orch.py dispatch-check --selection ${ID_C} ...\n`,
    `{"event":"select-receipt","run_id":"${ID_C}"}\n`,
  );
  assert.notDeepEqual(comparable(mismatched, true), comparable(consistent, true));
});

void test("F4: non-select command emitting a new 32-hex ID is NOT masked", () => {
  const args = ["dispatch-check", "--ref", "item-7"];
  const run1 = makeRun(
    args,
    `action: rerun orch.py dispatch-check --selection ${ID_A}\n`,
    `{"event":"select","run_id":"${ID_A}"}\n`,
  );
  const run2 = makeRun(
    args,
    `action: rerun orch.py dispatch-check --selection ${ID_B}\n`,
    `{"event":"select","run_id":"${ID_B}"}\n`,
  );
  assert.notDeepEqual(comparable(run1, true), comparable(run2, true));
});

void test("F4: select without --run-id auto does NOT mask 32-hex IDs", () => {
  const args = [
    "select",
    "--role",
    "implementer",
    "--complexity",
    "standard",
    "--risk",
    "low",
    "--ref",
    "item-7",
  ];
  const run1 = makeRun(
    args,
    `action: dispatch codex/gpt-6-2-sol @ high now; bind its run with orch.py dispatch-check --selection ${ID_A} ...\n`,
    `{"event":"select-receipt","run_id":"${ID_A}"}\n`,
  );
  const run2 = makeRun(
    args,
    `action: dispatch codex/gpt-6-2-sol @ high now; bind its run with orch.py dispatch-check --selection ${ID_B} ...\n`,
    `{"event":"select-receipt","run_id":"${ID_B}"}\n`,
  );
  assert.notDeepEqual(comparable(run1, true), comparable(run2, true));
});

void test("F4: select --run-id auto does NOT mask a pre-existing 32-hex ID from input", () => {
  const prior = `{"event":"select-receipt","run_id":"${EXISTING_ID}"}\n`;
  const run1 = makeRun(
    SELECT_AUTO,
    `action: dispatch codex/gpt-6-2-sol @ high now; bind its run with orch.py dispatch-check --selection ${ID_A} ...\n`,
    `${prior}{"event":"select-receipt","run_id":"${ID_A}"}\n`,
    prior,
  );
  const masked = comparable(run1, true);
  const ledger = masked.files["home/.config/agent-orchestration/ledger.jsonl"] ?? "";
  assert.ok(ledger.includes(EXISTING_ID), "pre-existing ID in input must stay unmasked");
  assert.ok(!ledger.includes(ID_A), "newly generated auto run_id must be masked");
});

void test("override auto IDs preserve the binding between output and receipt", () => {
  const args = ["select", "--override", "codex:gpt-6-2-sol@medium", "--reason", "trial"];
  const run = (printed: string, written: string) =>
    makeRun(
      args,
      `action: bind with --selection ${printed}\n`,
      `{"event":"select-receipt","run_id":"${written}"}\n`,
    );
  assert.deepEqual(comparable(run(ID_A, ID_A), true), comparable(run(ID_B, ID_B), true));
  assert.notDeepEqual(comparable(run(ID_A, ID_B), true), comparable(run(ID_C, ID_C), true));
});

void test("only a dispatch's exact two-hour expiry is masked", () => {
  const made = "2026-12-28T00:00:00+00:00";
  const masked = (event: string, expires: string, input = ""): boolean => {
    const body = `{"ts":"${made}","event":"${event}","expires_at":"${expires}"}\n`;
    const run = makeRun(["retro-check"], "", body, input);
    return Object.values(comparable(run, true).files).join("").includes("<ts+2h>");
  };
  const exact = "2026-12-28T02:00:00+00:00";
  assert.ok(masked("dispatch", exact));
  assert.ok(!masked("dispatch", "2026-12-28T02:00:00.000001+00:00"));
  assert.ok(!masked("dispatch-hold", exact));
  assert.ok(!masked("dispatch", exact, exact));
});

void test("an invalid expiry and a nested dispatch object stay unmasked", () => {
  const dispatch = (ts: string, expires: string): string =>
    `{"ts":"${ts}","event":"dispatch","expires_at":"${expires}"}`;
  const masked = (body: string): boolean => {
    const run = makeRun(["retro-check"], "", `${body}\n`);
    run.ran.end = Date.parse("2026-12-28T23:00:00Z");
    return Object.values(comparable(run, true).files).join("").includes("<ts+2h>");
  };
  const made = "2026-12-28T22:00:00+00:00";
  const exact = dispatch(made, "2026-12-29T00:00:00+00:00");
  assert.ok(masked(exact));
  assert.ok(!masked(dispatch(made, "2026-12-28T24:00:00+00:00")));
  assert.ok(!masked(`{"ts":"${made}","event":"dispatch-hold","held":${exact}}`));
});
