// The retry, status and manual queue texts a landing prints (cases.md F8.15-F8.17). Each expected
// text was printed by orch_landing_preflight and orch_landing_queue_receipt for the same namespace.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import type { LandArgs } from "../command.ts";
import {
  FailedRequiredChecks,
  forgeQueueCheck,
  freshReceipt,
  landingRetry,
  LandingRetry,
  manualQueue,
  manualQueueCheck,
  PendingRequiredChecks,
  PyKeyError,
  PyValueError,
  QueueOutcomeUnknown,
  statusCommand,
} from "./entry.ts";
import { mergeCommand, rewriteCommand } from "./queue-text.ts";

const [B, H, C] = ["b", "h", "c"].map((char) => char.repeat(40));
const BASE = {
  ref: "PR-7",
  risk: "high",
  target: "github.com/o/r#7",
  adapter: "github",
  operation: "merge",
  receipt: "r 1.json",
  base: B,
  head: H,
};
const ns = (extra: Record<string, unknown> = {}): LandArgs => ({ ...BASE, ...extra });
const CURRENT = { head: C ?? "", base_ref: "main" };
const LC = "orch.py land-check";
const TAIL = "--adapter github --target 'github.com/o/r#7'";
const RANGE = `--ref PR-7 --risk high --base ${B} --head ${H} ${TAIL}`;

void test("_fresh_receipt and _status_command rewrite the receipt or ask for the status", () => {
  assert.equal(
    freshReceipt(ns()),
    `${LC} --write-receipt 'r 1.json' --ref PR-7 --risk high ${TAIL}`,
  );
  assert.equal(
    freshReceipt(ns({ receipt: null })),
    `${LC} --write-receipt None --ref PR-7 --risk high ${TAIL}`,
  );
  assert.equal(
    statusCommand(ns({ write_receipt: "w.json" })),
    `${LC} --status --ref PR-7 --risk high ${TAIL} --receipt 'r 1.json'`,
  );
  // `str(a.receipt)` of a value argparse never sets is Python's to print.
  assert.throws(() => freshReceipt(ns({ receipt: 5 })), Defer);
});

void test("the rewrite and merge commands leave out the receipt and the range as Python does", () => {
  assert.equal(
    rewriteCommand(ns()),
    `${LC} --write-receipt 'r 1.json' --ref PR-7 --risk high ${TAIL} --operation merge`,
  );
  assert.equal(
    mergeCommand(ns()),
    `${LC} --operation merge --ref PR-7 --risk high ${TAIL} --operation merge --receipt 'r 1.json'`,
  );
});

void test("_landing_retry names the command that retries after each error (F8.15)", () => {
  const rows: [LandArgs, Error, string | null][] = [
    [ns(), new PyValueError("range changed before the merge"), freshReceipt(ns())],
    // `str(KeyError(text))` is its repr, which keeps "changed before".
    [
      ns({ receipt: null }),
      new PyKeyError("'changed before'"),
      `${LC} --ref PR-7 --risk high ${TAIL} --operation merge`,
    ],
    [
      ns({ receipt: null, operation: "queue" }),
      new LandingRetry("x"),
      `${LC} ${RANGE} --operation queue`,
    ],
    [
      ns({ _landing_retry_command: "orch.py land-check --again" }),
      new PendingRequiredChecks("h", ["a"]),
      "orch.py land-check --again",
    ],
    [
      ns({ _landing_retry_command: "" }),
      new FailedRequiredChecks("h", ["a"]),
      `${LC} ${RANGE} --operation merge --receipt 'r 1.json'`,
    ],
    [ns({ receipt: null }), new QueueOutcomeUnknown("x"), `${LC} ${RANGE} --operation merge`],
    [ns(), new QueueOutcomeUnknown("x"), null],
    [ns(), new PyValueError("x"), null],
  ];
  for (const [a, error, want] of rows) assert.equal(landingRetry(a, error), want, error.message);
  const saved = ns({ _landing_retry_command: ["orch.py"] });
  assert.throws(() => landingRetry(saved, new LandingRetry("x")), Defer);
});

/** The lines `manual_queue` prints, each with its newline. */
function printed(ref: string, head: string, land: unknown): string {
  let text = "";
  manualQueue(ref, head, land, (line) => (text += line + "\n"));
  return text;
}

const QUERY =
  "query($owner:String!, $name:String!, $number:Int!) { repository(owner:$owner, name:$name) { " +
  "pullRequest(number:$number) { headRefOid mergeQueueEntry { id } merged mergeCommit { oid } } } }";
const status = (owner: string, name: string, number: string) =>
  `status: gh api --hostname github.com graphql -f 'query=${QUERY}' -f owner=${owner} ` +
  `-f name=${name} -F number=${number}\n`;
const NO_LAND = "Land: add - Land: <command> to the target policy before admission\n";
const TIMELINE = "status: check the item timeline for admission, removal or merge\n";
const enqueue = (ref: string) => `enqueue: use the repository Land process for ${ref} at h1\n`;

void test("manual_queue prints the Land process and how to read the queue state (F8.16)", () => {
  const rows: [string, unknown, string][] = [
    [
      "github.com/o/r#7",
      "  make \t land\u2003now ",
      enqueue("github.com/o/r#7") + "Land: make land now\n" + status("o", "r", "7"),
    ],
    ["github.com/o/r#abc", null, enqueue("github.com/o/r#abc") + NO_LAND + TIMELINE],
    ["github.com/o/r/x#7", "", enqueue("github.com/o/r/x#7") + NO_LAND + TIMELINE],
    ["gitlab.com/o/r#7", 0, enqueue("gitlab.com/o/r#7") + NO_LAND + TIMELINE],
    [
      "github.com/o-o/r.r#12",
      "land it",
      enqueue("github.com/o-o/r.r#12") + "Land: land it\n" + status("o-o", "r.r", "12"),
    ],
  ];
  for (const [ref, land, want] of rows) assert.equal(printed(ref, "h1", land), want, ref);
  // Python prints the first line, then raises `'int' object has no attribute 'split'`.
  let lines = 0;
  assert.throws(() => manualQueue("github.com/o/r#7", "h", 5, () => lines++), Defer);
  assert.equal(lines, 0);
});

void test("_forge_queue_check and _manual_queue_check name the queue to check (F8.17)", () => {
  const check = `check github.com/o/r#7 at ${C} on main in the forge's merge queue`;
  assert.equal(
    forgeQueueCheck(ns({ target: null }), CURRENT),
    `check None at ${C} on main in the forge's merge queue`,
  );
  assert.throws(() => forgeQueueCheck(ns({ target: 7 }), CURRENT), Defer);
  // A namespace without the attribute raises an AttributeError in Python.
  const { target: _, ...untargeted } = BASE;
  assert.throws(() => forgeQueueCheck(untargeted, CURRENT), Defer);
  assert.equal(
    manualQueueCheck(ns(), CURRENT),
    `${check} and verify the PR's merge queue or merge state on GitHub`,
  );
  const reply = (outcome: string, adapter: string) =>
    `${LC} --queue-confirmation ${outcome} --head ${C} --operation merge --ref PR-7 --risk high ` +
    `--adapter ${adapter} --target 'github.com/o/r#7' --receipt 'r 1.json'`;
  assert.equal(
    manualQueueCheck(ns({ adapter: "/opt/a b" }), CURRENT),
    `${check}; if pending, run ${reply("pending", "'/opt/a b'")}; ` +
      `if absent after resolving any removal reason, run ${reply("not-admitted", "'/opt/a b'")}`,
  );
  // A head spelled `--ref` sits before `--operation`, which no canonical ref restores (#1591).
  const url = "https://github.com/o/r/pull/7";
  const odd = (outcome: string) =>
    `${LC} --queue-confirmation ${outcome} --head --ref --operation merge --ref ${url} ` +
    `--risk high --adapter /x --target 'github.com/o/r#7' --receipt 'r 1.json'`;
  assert.equal(
    manualQueueCheck(ns({ adapter: "/x", ref: url, head: "--ref" }), { ...CURRENT, head: "--ref" }),
    `check github.com/o/r#7 at --ref on main in the forge's merge queue; if pending, run ` +
      `${odd("pending")}; if absent after resolving any removal reason, run ${odd("not-admitted")}`,
  );
});
