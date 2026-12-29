import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import {
  argv,
  cap,
  fileArgs,
  RIVAL,
  type Row,
  runRows,
} from "./direct-final-harness.process.test.ts";
import { assets, lines, rounds } from "./verdict-harness.process.test.ts";

// Differential tests for direct `--final-review` edge cases (Refs #618):
// 1. Non-reviewer roles (`implementer`, `orchestrator`) -> native cap hold (exit 3).
// 2. `preferences.dispatch.verify: off` -> native observation check + final claim (exit 0/1/3).
// 3. Empty `--worker-run ""` and `%`-encoded `--worker-run` -> native validation/claim.
// 4. Controls: normal direct `--final-review` and zero-write deferrals.

const action = (text: string) => pythonRegex(`^action: ${text}`, "mu");
const withPreference = (text: string) => assets.replace("preferences:\n", `preferences:\n${text}`);
const verifyOff = withPreference("  dispatch:\n    verify: off\n");
const verifyOffAvoid = withPreference(
  "  dispatch:\n    verify: off\n  models:\n    avoid: [claude-opus-5-5]\n",
);
const askOnCap = withPreference("  review:\n    on_cap: ask\n");
const exactRounds = rounds(3).map((row) => ({ ...row, exact_run: true }));
const exactLedger = lines(...exactRounds, cap());
const t3Turn = "run:thread:thread%3Aabc:turn%3A1";
const bigExpected = () =>
  JSON.stringify({
    event: "select",
    requested: "claude:claude-opus-5-5@high",
    pad: "x".repeat(300 * 1024),
  });

const nonReviewerRows: Row[] = [
  {
    name: "implementer role with explicit turn holds on cap",
    args: argv({ "--role": "implementer" }),
    expect: "answered",
    exit: 3,
    oracle: action("run orch\\.py --harness t3 review-round --cap "),
  },
  {
    name: "implementer role without turn or observation holds on cap",
    args: argv({ "--role": "implementer", "--worker-run": null }),
    expect: "answered",
    exit: 3,
    oracle: action("run orch\\.py --harness t3 review-round --cap "),
  },
  {
    name: "orchestrator role with explicit turn holds on cap",
    args: argv({ "--role": "orchestrator" }),
    expect: "answered",
    exit: 3,
    oracle: action("run orch\\.py --harness t3 review-round --cap "),
  },
  {
    name: "orchestrator role without turn or observation holds on cap",
    args: argv({ "--role": "orchestrator", "--worker-run": null }),
    expect: "answered",
    exit: 3,
    oracle: action("run orch\\.py --harness t3 review-round --cap "),
  },
  {
    name: "implementer role with no cap row and on_cap ask",
    args: argv({ "--role": "implementer" }),
    files: { "assets.yaml": askOnCap },
    ledger: lines(...rounds(3)),
    expect: "answered",
    exit: 3,
    oracle: action("run orch\\.py --harness t3 review-round --cap .*, then report it to the user"),
  },
  {
    name: "implementer role with close-and-redesign cap",
    args: argv({ "--role": "implementer" }),
    ledger: lines(...rounds(3), cap({ decision: "close-and-redesign" })),
    expect: "answered",
    exit: 3,
    oracle: action("run orch\\.py --harness t3 review-round --cap "),
  },
  {
    name: "implementer role holds before checking malformed expected",
    args: argv({ "--role": "implementer", "--expected": "not-a-rung" }),
    expect: "answered",
    exit: 3,
    oracle: action("run orch\\.py --harness t3 review-round --cap "),
  },
  {
    name: "orchestrator role holds even with dispatch verify off",
    args: argv({ "--role": "orchestrator" }),
    files: { "assets.yaml": verifyOff },
    expect: "answered",
    exit: 3,
    oracle: action("run orch\\.py --harness t3 review-round --cap "),
  },
  {
    name: "implementer role holds without reading oversized --expected @FILE",
    args: argv({ "--role": "implementer", "--expected": "@big-expected.json" }),
    prepare: (repo) => writeFileSync(join(repo.work, "big-expected.json"), bigExpected()),
    expect: "answered",
    exit: 3,
    oracle: action("run orch\\.py --harness t3 review-round --cap "),
  },
];

const verifyOffRows: Row[] = [
  {
    name: "verify off claims explicit turn without dispatch-check row",
    files: { "assets.yaml": verifyOff },
    expect: "answered",
    exit: 0,
    oracle: pythonRegex("^dispatch-check: off$", "mu"),
  },
  {
    name: "verify off ignores malformed expected and claims turn",
    args: argv({ "--expected": "not-a-rung" }),
    files: { "assets.yaml": verifyOff },
    expect: "answered",
    exit: 0,
    oracle: pythonRegex("^dispatch-check: off$", "mu"),
  },
  {
    name: "verify off claims observed turn without --worker-run",
    args: fileArgs({ "--worker-run": null }),
    files: { "assets.yaml": verifyOff },
    observation: { childRunId: "obs-off-1", provider: "codex", model: "other" },
    expect: "answered",
    exit: 0,
    oracle: pythonRegex("^dispatch-check: off$", "mu"),
  },
  {
    name: "verify off refuses conflicting observed turn",
    args: fileArgs(),
    files: { "assets.yaml": verifyOff },
    observation: { childRunId: RIVAL },
    expect: "answered",
    exit: 1,
    oracle: action(
      `use an observation for the recorded worker and run or pass --worker-run=${RIVAL}`,
    ),
  },
  {
    name: "verify off refuses absent observation file",
    args: fileArgs(),
    files: { "assets.yaml": verifyOff },
    expect: "answered",
    exit: 1,
    oracle: action("pass a readable JSON object with --observed FILE or --observed -"),
  },
  {
    name: "verify off with empty explicit turn holds for --worker-run",
    args: argv({ "--worker-run": "" }),
    files: { "assets.yaml": verifyOff },
    expect: "answered",
    exit: 3,
    oracle: action(
      'run orch\\.py .*dispatch-check --final-review .* --worker-run "\\$REVIEW_RUN_ID"$',
    ),
  },
  {
    name: "verify off ignores oversized --expected @FILE and claims turn",
    args: argv({ "--expected": "@big-expected.json" }),
    files: { "assets.yaml": verifyOff },
    prepare: (repo) => writeFileSync(join(repo.work, "big-expected.json"), bigExpected()),
    expect: "answered",
    exit: 0,
    oracle: pythonRegex("^dispatch-check: off$", "mu"),
  },
  {
    name: "verify off with valid --observed skips nonexistent --catalog",
    args: fileArgs({ "--worker-run": null, "--catalog": "missing-catalog.yaml" }),
    files: { "assets.yaml": verifyOff },
    observation: { childRunId: "obs-off-nocat-1", provider: "codex", model: "other" },
    expect: "answered",
    exit: 0,
    oracle: pythonRegex("^dispatch-check: off$", "mu"),
  },
];

const turnRows: Row[] = [
  {
    name: "empty explicit turn holds for --worker-run",
    args: argv({ "--worker-run": "" }),
    expect: "answered",
    exit: 3,
    oracle: action(
      'run orch\\.py .*dispatch-check --final-review .* --worker-run "\\$REVIEW_RUN_ID"$',
    ),
  },
  {
    name: "empty explicit turn adopts observed turn from file",
    args: fileArgs({ "--worker-run": "" }),
    observation: {
      provider: "claude",
      model: "claude-opus-5-5",
      service_tier: "default",
      childRunId: "obs-adopted-1",
    },
    expect: "answered",
    exit: 0,
  },
  {
    name: "empty explicit turn still refuses malformed expected first",
    args: argv({ "--worker-run": "", "--expected": "not-a-rung" }),
    expect: "answered",
    exit: 1,
    oracle: action("pass --expected P:M@E"),
  },
  {
    name: "percent-encoded explicit turn claims beside exact rounds",
    args: argv({ "--worker-run": "turn%3A1" }),
    ledger: exactLedger,
    expect: "answered",
    exit: 0,
  },
  {
    name: "percent-encoded t3 turn with complete flags verifies beside exact rounds",
    args: argv({ "--worker-run": t3Turn, "--effort": "high" }),
    ledger: exactLedger,
    expect: "answered",
    exit: 0,
    oracle: pythonRegex("^dispatch-check: ok$", "mu"),
  },
  {
    name: "percent-encoded explicit turn with verify off claims beside exact rounds",
    args: argv({ "--worker-run": "turn%3A1" }),
    files: { "assets.yaml": verifyOff },
    ledger: exactLedger,
    expect: "answered",
    exit: 0,
    oracle: pythonRegex("^dispatch-check: off$", "mu"),
  },
];

const controlRows: Row[] = [
  {
    name: "control: normal direct final review with complete flags",
    args: argv({ "--effort": "high" }),
    expect: "answered",
    exit: 0,
    oracle: pythonRegex("^dispatch-check: ok$", "mu"),
  },
  {
    name: "control: percent-encoded turn beside inexact rounds defers with zero writes",
    args: argv({ "--worker-run": "turn%3A1" }),
    expect: "deferred",
    exit: 0,
  },
  {
    name: "control: invalid non-empty turn defers with zero writes",
    args: argv({ "--worker-run": "bad turn" }),
    expect: "deferred",
    exit: 1,
    oracle: action("invalid run ID 'bad turn'"),
  },
  {
    name: "control: verify off with models.avoid defers with zero writes",
    files: { "assets.yaml": verifyOffAvoid },
    expect: "deferred",
    exit: 3,
    oracle: pythonRegex(String.raw`^dispatch-check: mismatch \(model_policy\)$`, "mu"),
  },
  {
    name: "control: verify check with valid --observed and nonexistent --catalog defers cleanly",
    args: fileArgs({ "--catalog": "missing-catalog.yaml" }),
    observation: {
      provider: "claude",
      model: "claude-opus-5-5",
      service_tier: "default",
      childRunId: "run-1",
    },
    expect: "deferred",
    exit: 1,
    oracle: action("restore the selection catalog before checking dispatch"),
  },
];

await runRows("direct final review edge cases", [
  ...nonReviewerRows,
  ...verifyOffRows,
  ...turnRows,
  ...controlRows,
]);
