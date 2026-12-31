import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import {
  flags,
  identity,
  lines,
  makeLock,
  pull,
  receipt,
  ref,
  rounds,
  runCases,
  shasOf,
  type Case,
  type Checkout,
  type Fields,
} from "./verdict-harness.process.test.ts";

const range = shasOf();
const { base, head } = range;

const cap = (over: Fields = {}): Fields => ({
  event: "review-cap",
  repo: "r",
  ref: cleanRef(ref),
  decision: "final-review",
  ts: "2026-03-02T10:00:00+00:00",
  base,
  head,
  cycle: "c".repeat(32),
  ref_identity: identity,
  host_id: "h",
  skill_version: "1.0.0",
  idempotency_key: "1".repeat(32),
  ...over,
});

const ledger = (decision: Fields = cap(), extra: Fields[] = []): string =>
  lines(receipt({ ...range, review_families: ["claude"] }), ...rounds(3), decision, ...extra);

const finalArgs = (): string[] => [
  ...flags({
    "--base": base,
    "--head": head,
    "--provider": null,
    "--model": null,
    "--effort": null,
    "--service-tier": null,
    "--worker-run": null,
    "--harness": "t3",
  }),
  "--final-review",
  "--repo-dir",
  ".",
  "--observed",
  "observed.json",
];

const writeObserved =
  (payload: Fields) =>
  (repo: Checkout): void => {
    pull(repo);
    writeFileSync(join(repo.work, "observed.json"), JSON.stringify(payload));
  };

const okNoRun: Fields = {
  providerInstanceId: "claude",
  model: "claude-opus-5-5",
  options: [
    { id: "effort", value: "high" },
    { id: "fastMode", value: false },
  ],
};

const unverifiedNoRun: Fields = {
  providerInstanceId: "claude",
  model: "claude-opus-5-5",
  options: [{ id: "fastMode", value: false }],
};

const badWorkerNoRun: Fields = {
  providerInstanceId: "claude",
  model: "claude-opus-5-5",
  childThreadId: "bad id",
  options: [{ id: "fastMode", value: false }],
};

// The locks an install holds once a receipt is bound.
const LOCKS = ["reviews", "write", "retro", "gates.json"].map(
  (name) => `ledger.jsonl.${name}.lock.sqlite`,
);
const withLocks =
  (payload: Fields, junk?: string) =>
  (repo: Checkout): void => {
    writeObserved(payload)(repo);
    for (const lock of LOCKS) makeLock(join(repo.work, "../home", lock), lock === junk);
  };

const unverifiedRun: Fields = {
  ...unverifiedNoRun,
  childRunId: "run-1",
  childThreadId: "thread-1",
};

const boundFinal = (over: { worker?: string; turn?: string }): string => {
  const turn = over.turn ?? "run-1";
  return ledger(cap({ worker_run: turn, selection: "sel-1", exact_run: true }), [
    receipt({
      ...range,
      review_families: ["claude"],
      event: "select",
      worker_run: turn,
      exact_run: true,
      ...(over.worker === undefined ? {} : { worker: over.worker }),
    }),
  ]);
};

const mismatchNoRun: Fields = {
  providerInstanceId: "claude",
  model: "claude-opus-5-5",
  options: [
    { id: "effort", value: "low" },
    { id: "fastMode", value: false },
  ],
};

const missingTurnOutput = pythonRegex(
  String.raw`^action: pass the worker turn ID in --observed or with --worker-run\n\Z`,
);

const cases: Case[] = [
  {
    name: "final review observed missing run with ok settings reports missing turn natively",
    args: finalArgs(),
    ledger: ledger(),
    files: { "ledger.jsonl.gates.json": "{}" },
    prepare: writeObserved(okNoRun),
    oracleExitCode: 1,
    oracleOutput: missingTurnOutput,
  },
  {
    name: "final review observed missing run and effort reports missing turn natively",
    args: finalArgs(),
    ledger: ledger(),
    files: { "ledger.jsonl.gates.json": "{}" },
    prepare: writeObserved(unverifiedNoRun),
    oracleExitCode: 1,
    oracleOutput: missingTurnOutput,
  },
  {
    name: "final review observed missing run with invalid worker and missing effort defers to Python",
    args: finalArgs(),
    ledger: ledger(),
    files: { "ledger.jsonl.gates.json": "{}" },
    prepare: writeObserved(badWorkerNoRun),
    defers: true,
    refused: true,
  },
  {
    name: "final review observed missing run without cap decision defers to Python",
    args: finalArgs(),
    ledger: lines(receipt({ ...range, review_families: ["claude"] }), ...rounds(3)),
    files: { "ledger.jsonl.gates.json": "{}" },
    prepare: writeObserved(okNoRun),
    defers: true,
    refused: true,
  },
  {
    name: "final review observed missing run with bound cap slot defers to Python",
    args: finalArgs(),
    ledger: ledger(cap({ worker_run: "run-9", selection: "sel-9", exact_run: true })),
    files: { "ledger.jsonl.gates.json": "{}" },
    prepare: writeObserved(okNoRun),
    defers: true,
    refused: true,
  },
  {
    name: "final review observed missing run with mismatch settings defers to Python",
    args: finalArgs(),
    ledger: ledger(),
    files: { "ledger.jsonl.gates.json": "{}" },
    prepare: writeObserved(mismatchNoRun),
    defers: true,
    refused: true,
  },
  {
    name: "final review observed replay missing effort answers natively",
    args: finalArgs(),
    ledger: ledger(cap({ worker_run: "run-1", selection: "sel-1", exact_run: true }), [
      receipt({
        ...range,
        review_families: ["claude"],
        event: "select",
        worker_run: "run-1",
        exact_run: true,
      }),
    ]),
    files: { "ledger.jsonl.gates.json": "{}" },
    prepare: withLocks(unverifiedNoRun),
  },
  // Partial replays of a bound final review.
  ...(
    [
      ["without a turn", unverifiedNoRun, {}],
      ["without a model", { ...unverifiedRun, model: undefined }, {}],
      ["against another bound worker", unverifiedRun, { worker: "other", oracleExitCode: 1 }],
      ["against another bound turn", unverifiedRun, { turn: "other", oracleExitCode: 1 }],
    ] as const
  ).map(([name, payload, over]) => ({
    name: `final review partial replay ${name}`,
    args: finalArgs(),
    ledger: boundFinal(over),
    files: { "ledger.jsonl.gates.json": "{}" },
    prepare: withLocks(payload),
    ...("oracleExitCode" in over ? { oracleExitCode: over.oracleExitCode } : {}),
  })),
  {
    name: "final review partial replay under an unusable write lock",
    args: finalArgs(),
    ledger: boundFinal({}),
    files: { "ledger.jsonl.gates.json": "{}" },
    prepare: withLocks(unverifiedRun, "ledger.jsonl.write.lock.sqlite"),
    oracleExitCode: 1,
  },
  {
    name: "final review partial replay without the permanent locks",
    args: finalArgs(),
    ledger: boundFinal({}),
    files: { "ledger.jsonl.gates.json": "{}" },
    prepare: writeObserved(unverifiedRun),
    strictState: true,
    defers: true,
  },
  {
    name: "final review partial replay against an unclaimed cap slot",
    args: finalArgs(),
    ledger: ledger(cap(), [
      receipt({
        ...range,
        review_families: ["claude"],
        event: "select",
        worker_run: "run-1",
        exact_run: true,
      }),
    ]),
    files: { "ledger.jsonl.gates.json": "{}" },
    prepare: withLocks(unverifiedRun),
  },
  {
    name: "final review observed with run still binds natively",
    args: finalArgs(),
    ledger: ledger(),
    files: { "ledger.jsonl.gates.json": "{}" },
    prepare: writeObserved({ ...okNoRun, childRunId: "observed-run" }),
  },
];

assert.ok(cases.length > 0);
await runCases(cases);
