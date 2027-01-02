import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  append,
  argv,
  cap,
  LOCKS,
  plant,
  range,
  RIVAL,
  type Row,
  runRows,
} from "./direct-final-harness.process.test.ts";
import {
  action,
  shadow,
  complete,
  history,
  observedTurn,
  otherClaim,
  sameClaim,
  earlier,
  otherPull,
} from "./direct-final-rivals.fixture.ts";
import { python } from "./direct-final-sandbox.fixture.ts";
import { assets, lines, round } from "./verdict-harness.process.test.ts";

// Rivals on an explicit final turn without a receipt (B11a, #3495) appearing between the pre-read
// and the locked re-read, and the permanent lock files around the claim. An answer matches
// `orch.py`, files included; a defer writes nothing and Python's fallback answers as the oracle.

const locked: Row[] = [
  {
    name: "another turn claims before the lock (real writer, complete settings)",
    args: argv(complete),
    inject: {
      at: "beforeLock",
      change: (box) =>
        assert.equal(python(box, argv({ ...complete, "--worker-run": RIVAL })).status, 0),
    },
    expect: "deferred",
    exit: 3,
  },
  {
    name: "another turn's claim appears inside the lock",
    inject: { at: "insideLock", change: plant(otherClaim) },
    expect: "deferred",
    exit: 3,
  },
  {
    name: "the same turn's claim appears inside the lock",
    inject: { at: "insideLock", change: plant(sameClaim) },
    expect: "deferred",
    exit: 0,
  },
  {
    name: "a round of the same turn appears inside the lock",
    inject: {
      at: "insideLock",
      change: append(lines(round({ ref: history[0]?.ref, run_id: "run-1", round: 4 }))),
    },
    expect: "deferred",
    exit: 3,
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
    exit: 0,
  },
  {
    name: "another turn's check row appears inside the lock",
    inject: { at: "insideLock", change: plant(earlier) },
    expect: "answered",
    exit: 0,
  },
  {
    name: "another repository's round sharing the number appears inside the lock",
    inject: { at: "insideLock", change: append(lines(shadow)) },
    expect: "deferred",
    exit: 0,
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
    exit: 0,
  },
  {
    name: "a new commit on the checkout at the lock",
    inject: { at: "beforeLock", change: (box) => box.repo.commit("note.txt", "z") },
    expect: "answered",
    exit: 0,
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
    expect: "answered",
    exit: 0,
  },
];

const locks: Row[] = LOCKS.map((missing) => ({
  name: `partial settings without ${missing}`,
  locks: LOCKS.filter((lock) => lock !== missing),
  expect: missing.includes("gates") ? "answered" : "deferred",
  exit: 0,
}));
locks.push({
  name: "complete settings without a gate index or its lock",
  args: argv(complete),
  locks: LOCKS.filter((lock) => !lock.includes("gates")),
  prepare: (repo) => rmSync(join(repo.work, "../home/ledger.jsonl.gates.json")),
  expect: "answered",
  exit: 0,
});
locks.push(
  ...LOCKS.map((missing): Row => ({
    name: `complete settings without ${missing}`,
    args: argv(complete),
    locks: LOCKS.filter((lock) => lock !== missing),
    expect: "deferred",
    exit: 0,
  })),
);

await runRows("final claim rivals", [...locked, ...locks]);
