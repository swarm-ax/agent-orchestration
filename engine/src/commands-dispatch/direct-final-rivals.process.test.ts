import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import {
  append,
  argv,
  cap,
  LOCKS,
  RIVAL,
  plant,
  range,
  type Row,
  runRows,
  seed,
} from "./direct-final-harness.process.test.ts";
import { assets, identity, lines, ref, round, rounds } from "./verdict-harness.process.test.ts";

// Rival claims on an explicit final turn without a receipt (B11a, #3495): another turn, selection
// or pull request competing for the final-review slot, present before the call or appearing
// between the pre-read and the locked re-read; and the slot, run, range and lock checks around the
// claim. An answer matches `orch.py`, files included; a defer writes nothing and Python's fallback
// answers as the oracle.

const action = (text: string) => pythonRegex(`^action: ${text}`, "mu");
const capCommand = action("run orch\\.py --harness t3 review-round --cap ");
const observedTurn = { provider: "claude", model: "claude-opus-5-5", service_tier: "default" };
const shadow = round({ repo: "other", ref: "#12", ref_identity: undefined });
const complete = { "--effort": "high" };
const history = rounds(3);
const claim = { status: 0, events: ["review-cap", "dispatch-check"] };
const otherClaim = seed(argv({ "--worker-run": RIVAL }), claim);
const sameClaim = seed(argv(), claim);
// Another reviewer turn's verified check of the pull request, recorded before the cap.
const earlier = seed(argv({ ...complete, "--worker-run": RIVAL }).slice(0, -1), {
  status: 0,
  events: ["dispatch-check"],
  ledger: lines(...history.slice(0, 2)),
});
assert.ok(earlier.rows.includes(`"run_id":"${RIVAL}"`), earlier.rows);
const decided = (...rows: Record<string, unknown>[]) => lines(...history, ...rows);
const otherPull = { ...identity, item_id: "13" };
const usedTurn = history.map((row, at) => (at === 2 ? { ...row, run_id: "run-1" } : row));

const seeded: Row[] = [
  {
    name: "slot claimed by another turn",
    ledger: decided(cap()) + otherClaim.rows,
    expect: "deferred",
    exit: 3,
    oracle: capCommand,
  },
  {
    name: "slot claimed by the same turn",
    ledger: decided(cap()) + sameClaim.rows,
    expect: "deferred",
  },
  {
    name: "slot claimed by the same turn through a selection",
    ledger: decided(cap({ selection: "sel-9", worker_run: "run-1", exact_run: true })),
    expect: "deferred",
    exit: 1,
    oracle: action(
      "rerun dispatch-check --final-review with --selection=sel-9 and --worker-run=run-1",
    ),
  },
  {
    name: "slot claimed by another turn through a selection",
    ledger: decided(cap({ selection: "sel-9", worker_run: RIVAL, exact_run: true })),
    expect: "deferred",
    exit: 3,
    oracle: capCommand,
  },
  {
    name: "turn already used by a review round",
    ledger: lines(...usedTurn, cap()),
    expect: "deferred",
    exit: 3,
    oracle: action("dispatch a fresh reviewer turn and rerun dispatch-check --final-review"),
  },
  {
    name: "a round of another turn records a cap decision",
    ledger: decided(cap(), round({ run_id: "run-9", round: 4, cap_decision: "land" })),
    expect: "deferred",
  },
  {
    name: "final review spent by the claiming turn",
    ledger: decided(
      cap({ worker_run: RIVAL, exact_run: true, selection: null }),
      round({
        ...range,
        ref: cleanRef(ref),
        run_id: RIVAL,
        round: 4,
        outcome: "clean",
        cap_decision: "land",
      }),
    ),
    expect: "deferred",
    exit: 3,
    oracle: capCommand,
  },
  {
    name: "a closed round",
    ledger: decided(
      cap(),
      round({ ref: cleanRef(ref), run_id: "run-9", round: 4, cap_decision: "close-and-redesign" }),
    ),
    expect: "deferred",
  },
  {
    name: "older decision claimed by another turn, latest unclaimed",
    ledger: decided(
      cap({ cycle: "b".repeat(32), worker_run: RIVAL, exact_run: true, selection: null }),
      cap(),
    ),
    expect: "answered",
  },
  {
    name: "latest decision claimed by another turn",
    ledger: decided(cap({ cycle: "b".repeat(32) }), cap({ worker_run: RIVAL, exact_run: true })),
    expect: "deferred",
    exit: 3,
    oracle: capCommand,
  },
  {
    name: "another turn's earlier check row",
    ledger: lines(...history.slice(0, 2)) + earlier.rows + lines(...history.slice(2), cap()),
    files: { "ledger.jsonl.gates.json": earlier.gates ?? "{}" },
    expect: "answered",
  },
  {
    name: "another pull request's claimed slot",
    ledger: decided(
      cap(),
      cap({ ref: "github.com/o/r#13", ref_identity: otherPull, worker_run: RIVAL }),
    ),
    expect: "answered",
  },
  {
    name: "slot claimed by an encoded turn",
    ledger: decided(cap({ worker_run: "rival%2D1", exact_run: true })),
    expect: "deferred",
  },
  {
    name: "another repository's round shares the number",
    ledger: decided(cap(), shadow),
    expect: "deferred",
  },
  {
    name: "another repository's claim shares the number",
    ledger: decided(cap(), {
      ...shadow,
      event: "review-cap",
      decision: "final-review",
      worker_run: RIVAL,
    }),
    expect: "deferred",
  },
  {
    name: "no review-cap decision",
    ledger: lines(...history),
    expect: "deferred",
    exit: 3,
    oracle: capCommand,
  },
  {
    name: "decision to close and redesign",
    ledger: decided(cap({ decision: "close-and-redesign" })),
    expect: "deferred",
    exit: 3,
    oracle: capCommand,
  },
  {
    name: "decision pinning another range",
    ledger: decided(cap({ head: "f".repeat(40) })),
    expect: "deferred",
    exit: 1,
    oracle: action(`rerun dispatch-check --final-review with --base ${range.base} --head f{40}`),
  },
  {
    name: "decision without its cycle",
    ledger: decided(cap({ cycle: undefined, ts: undefined })),
    expect: "deferred",
    exit: 1,
    oracle: action("restore the timestamp of the original review-cap decision"),
  },
];

const locked: Row[] = [
  {
    name: "another turn claims before the lock (real writer, complete settings)",
    args: argv(complete),
    inject: {
      at: "beforeLock",
      change: (box) =>
        assert.equal(box.python(argv({ ...complete, "--worker-run": RIVAL })).status, 0),
    },
    expect: "deferred",
  },
  {
    name: "another turn's claim appears inside the lock",
    inject: { at: "insideLock", change: plant(otherClaim) },
    expect: "deferred",
  },
  {
    name: "the same turn's claim appears inside the lock",
    inject: { at: "insideLock", change: plant(sameClaim) },
    expect: "deferred",
  },
  {
    name: "a round of the same turn appears inside the lock",
    inject: {
      at: "insideLock",
      change: append(lines(round({ ref: history[0]?.ref, run_id: "run-1", round: 4 }))),
    },
    expect: "deferred",
  },
  {
    name: "another pull request's claim appears inside the lock",
    inject: {
      at: "insideLock",
      change: append(
        lines(cap({ ref: "github.com/o/r#13", ref_identity: otherPull, worker_run: RIVAL })),
      ),
    },
    expect: "answered",
  },
  {
    name: "another turn's check row appears inside the lock",
    inject: { at: "insideLock", change: plant(earlier) },
    expect: "answered",
  },
  {
    name: "another repository's round sharing the number appears inside the lock",
    inject: { at: "insideLock", change: append(lines(shadow)) },
    expect: "deferred",
  },
  {
    name: "the observation names another turn at the lock",
    observation: { ...observedTurn, childRunId: "run-1" },
    inject: {
      at: "beforeLock",
      change: (box) =>
        writeFileSync(
          join(box.work, "observed.json"),
          JSON.stringify({ ...observedTurn, childRunId: RIVAL }),
        ),
    },
    expect: "answered",
    exit: 1,
    oracle: action(
      `use an observation for the recorded worker and run or pass --worker-run=${RIVAL}`,
    ),
  },
  {
    name: "the default branch moves to the head at the lock",
    inject: {
      at: "beforeLock",
      change: (box) => box.repo.git("update-ref", "refs/remotes/origin/main", range.head),
    },
    expect: "answered",
  },
  {
    name: "a new commit on the checkout at the lock",
    inject: { at: "beforeLock", change: (box) => box.repo.commit("note.txt", "z") },
    expect: "answered",
  },
  {
    name: "dispatch verification turns off at the lock",
    inject: {
      at: "insideLock",
      change: (box) =>
        writeFileSync(
          box.env.AGENT_ORCHESTRATION_ASSETS,
          assets.replace("preferences:\n", "preferences:\n  dispatch:\n    verify: off\n"),
        ),
    },
    expect: "deferred",
  },
];

const locks: Row[] = LOCKS.map((missing) => ({
  name: `partial settings without ${missing}`,
  locks: LOCKS.filter((lock) => lock !== missing),
  expect: missing.includes("gates") ? "answered" : "deferred",
}));
locks.push({
  name: "complete settings without a gate index or its lock",
  args: argv(complete),
  locks: LOCKS.filter((lock) => !lock.includes("gates")),
  prepare: (repo) => rmSync(join(repo.work, "../home/ledger.jsonl.gates.json")),
  expect: "answered",
});
locks.push(
  ...LOCKS.map((missing): Row => ({
    name: `complete settings without ${missing}`,
    args: argv(complete),
    locks: LOCKS.filter((lock) => lock !== missing),
    expect: "deferred",
  })),
);

await runRows("final claim rivals", [...seeded, ...locked, ...locks]);
