import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import {
  argv,
  fileArgs,
  range,
  type Row,
  runRows,
  RIVAL,
} from "./direct-final-harness.process.test.ts";
import { assets, paused } from "./verdict-harness.process.test.ts";

// The refusals orch.py can give an explicit final turn without a receipt (B11a, #3495), and the
// setting flags of a partial observation. Each native answer matches `orch.py` byte for byte,
// files included; a defer writes nothing and leaves the call to Python, whose refusal the case
// names. Here and in direct-final-rivals.process.test.ts: the refusals and mismatch reasons of
// orch_dispatch_check.py, the pause and Skill-version holds, and the final-slot holds of
// `orch_review_cap.dispatch_hold`. Not covered:
// - needing a receipt (`--selection`) or a recorded worker: "receipt already bound", its ref
//   retry, "use the worker and turn already bound", `retry_dispatch`, and the refusal of an
//   observation for another worker without a --worker-run to suggest;
// - identity admission holds (read only with `--selection` or `--role orchestrator`);
// - the cap's correction cycle and its update after a `land` final (`--available`, correction
//   preferences);
// - the `pay_per_use`, `approved_fast`, `approved_emergency`, `provider_policy` and
//   `service_tier_policy` mismatch reasons, ProviderConfigurationError, and an unreadable plan
//   file.

const action = (text: string) => pythonRegex(`^action: ${text}`, "mu");
const observed = {
  provider: "claude",
  model: "claude-opus-5-5",
  service_tier: "default",
  childRunId: "run-1",
};
const withPreference = (text: string) => assets.replace("preferences:\n", `preferences:\n${text}`);
const verifyOff = withPreference("  dispatch:\n    verify: off\n");

const flagRows: Row[] = [
  { name: "provider flag missing", args: argv({ "--provider": null }), expect: "answered" },
  { name: "model flag missing", args: argv({ "--model": null }), expect: "answered" },
  { name: "service tier flag missing", args: argv({ "--service-tier": null }), expect: "answered" },
  {
    name: "only the executed model flag",
    args: argv({
      "--provider": null,
      "--model": null,
      "--service-tier": null,
      "--executed-model": "claude-opus-5-5",
    }),
    expect: "answered",
  },
  { name: "empty provider flag", args: argv({ "--provider": "" }), expect: "answered" },
  { name: "unknown effort flag", args: argv({ "--effort": "unknown" }), expect: "answered" },
];

const holds: Row[] = [
  {
    name: "observation file absent",
    args: fileArgs(),
    expect: "answered",
    exit: 1,
    oracle: action("pass a readable JSON object with --observed FILE or --observed -"),
  },
  {
    name: "observation file not JSON",
    observationText: "{",
    expect: "answered",
    exit: 1,
    oracle: action("pass a readable JSON object"),
  },
  {
    name: "observation file empty",
    observationText: "",
    expect: "answered",
    exit: 1,
    oracle: action("pass a readable JSON object"),
  },
  ...(
    [
      ["a list", []],
      ["a string", "claude"],
      ["a number", 1],
      ["null", null],
    ] as const
  ).map(([label, value]): Row => ({
    name: `observation ${label}`,
    observationText: JSON.stringify(value),
    expect: "answered",
    exit: 1,
    oracle: action("pass one JSON object with the worker's observed settings"),
  })),
  {
    name: "observation file and setting flags",
    observation: observed,
    args: fileArgs({ "--provider": "claude" }),
    expect: "answered",
    exit: 1,
    oracle: action("pass --observed FILE\\|- or the observed setting flags"),
  },
  {
    name: "observed turn differs from the explicit turn",
    observation: { ...observed, childRunId: RIVAL },
    expect: "answered",
    exit: 1,
    oracle: action(
      `use an observation for the recorded worker and run or pass --worker-run=${RIVAL}`,
    ),
  },
  {
    name: "observed turn is no run ID",
    observation: { ...observed, childRunId: "bad turn" },
    expect: "deferred",
    exit: 1,
    oracle: action("invalid run ID 'bad turn'"),
  },
  {
    name: "observed provider mismatches",
    observation: { ...observed, provider: "codex" },
    expect: "deferred",
    exit: 3,
    oracle: pythonRegex(String.raw`^dispatch-check: mismatch \(provider\)$`, "mu"),
  },
  {
    name: "observed effort below the expected one",
    observation: { ...observed, effort: "low" },
    expect: "deferred",
    exit: 3,
    oracle: pythonRegex(String.raw`^dispatch-check: mismatch \(effort\)$`, "mu"),
  },
  {
    name: "observed model mismatches",
    observation: { ...observed, model: "claude-sonnet-5-5" },
    expect: "deferred",
    exit: 3,
    oracle: pythonRegex(String.raw`^dispatch-check: mismatch \(model\)$`, "mu"),
  },
  {
    name: "observed service tier above the expected one",
    observation: { ...observed, service_tier: "fast" },
    expect: "deferred",
    exit: 3,
    oracle: pythonRegex(String.raw`^dispatch-check: mismatch \(service_tier`, "mu"),
  },
  {
    name: "observed model avoided by preference",
    observation: observed,
    files: {
      "assets.yaml": withPreference("  models:\n    avoid: [claude-opus-5-5]\n"),
    },
    expect: "deferred",
    exit: 3,
    oracle: pythonRegex(String.raw`^dispatch-check: mismatch \(model_policy\)$`, "mu"),
  },
  {
    name: "malformed expected rung",
    args: argv({ "--expected": "claude" }),
    expect: "answered",
    exit: 1,
    oracle: action("pass --expected P:M@E"),
  },
  {
    name: "unreadable expected receipt",
    args: argv({ "--expected": "@missing.json" }),
    expect: "answered",
    exit: 1,
    oracle: action("pass a readable JSON select receipt with --expected @FILE"),
  },
  {
    name: "expected receipt that is no select row",
    args: argv({ "--expected": "@receipt.json" }),
    prepare: (repo) => writeFileSync(join(repo.work, "receipt.json"), "{}"),
    expect: "answered",
    exit: 1,
    oracle: action("pass a select ledger row with --expected @FILE"),
  },
  {
    name: "expected receipt of another role",
    args: argv({ "--expected": "@receipt.json" }),
    prepare: (repo) =>
      writeFileSync(
        join(repo.work, "receipt.json"),
        JSON.stringify({
          event: "select",
          requested: "claude:claude-opus-5-5@high",
          role: "implementer",
        }),
      ),
    expect: "answered",
    exit: 1,
    oracle: action("match --role 'reviewer' to the receipt role 'implementer' or omit --role"),
  },
  {
    name: "a plan pausing this pull request",
    files: paused("ref o/r#12"),
    expect: "answered",
  },
  {
    name: "invalid dispatch verification setting",
    files: { "assets.yaml": withPreference("  dispatch:\n    verify: maybe\n") },
    expect: "deferred",
    exit: 1,
    oracle: action("set preferences.dispatch.verify to check or off"),
  },
  {
    name: "unreadable selection catalog",
    args: argv({ "--catalog": "missing-catalog.yaml" }),
    expect: "deferred",
    exit: 1,
    oracle: action("restore the selection catalog before checking dispatch"),
  },
  {
    name: "policy needing a newer skill",
    prepare: (repo) =>
      repo.commit("AGENTS.md", "## Orchestration\n\n- Repo-name: r\n- Skill-version: >=99.0.0\n"),
    expect: "deferred",
    exit: 3,
    oracle: action("hold dispatch; "),
  },
  {
    name: "unreadable ledger file",
    prepare: (repo) => chmodSync(join(repo.work, "../home/ledger.jsonl"), 0o000),
    expect: "deferred",
    exit: 3,
    oracle: action("hold review; restore access to the review ledger"),
  },
  {
    name: "read-only ledger file",
    prepare: (repo) => chmodSync(join(repo.work, "../home/ledger.jsonl"), 0o444),
    expect: "deferred",
    exit: 1,
    oracle: action("restore ledger access and rerun"),
  },
  {
    name: "empty explicit turn",
    args: argv({ "--worker-run": "" }),
    expect: "deferred",
    exit: 3,
    oracle: action(
      'run orch\\.py .*dispatch-check --final-review .* --worker-run "\\$REVIEW_RUN_ID"$',
    ),
  },
  {
    name: "final review by an implementer",
    args: argv({ "--role": "implementer" }),
    expect: "deferred",
    exit: 3,
    oracle: action("run orch\\.py --harness t3 review-round --cap "),
  },
  {
    name: "head outside the checkout",
    args: argv({ "--head": "e".repeat(40) }),
    expect: "deferred",
    exit: 1,
    oracle: action(
      `rerun dispatch-check --final-review with --base ${range.base} --head ${range.head}`,
    ),
  },
  {
    name: "empty item label",
    args: argv({ "--ref": " " }),
    expect: "deferred",
    exit: 1,
    oracle: action("pass a single-line item label with --ref"),
  },
  {
    name: "dispatch verification off",
    files: { "assets.yaml": verifyOff },
    expect: "deferred",
    exit: 0,
    oracle: pythonRegex("^dispatch-check: off$", "mu"),
  },
  {
    name: "unreadable ledger",
    ledger: "{not json\n",
    expect: "deferred",
    exit: 3,
    oracle: action("hold review; repair malformed review ledger row in ledger.jsonl line 1"),
  },
];

await runRows("final claim holds", [...flagRows, ...holds]);
