import { pythonRegex } from "../parity/regex.ts";
import {
  assets,
  flags,
  lines,
  receipt,
  runCases,
  type Case,
} from "./verdict-harness.process.test.ts";

const snapshot = {
  providerInstanceId: "claude",
  model: "claude-sonnet-5-5",
  effort: "high",
  serviceTier: "default",
};

function observed(
  name: string,
  harness: string,
  payload: object,
  options: Partial<Case> = {},
): Case {
  return {
    name,
    args: [
      ...flags({
        "--harness": harness,
        "--provider": null,
        "--model": null,
        "--effort": null,
        "--service-tier": null,
        "--worker-run": null,
        "--observed": "../home/observed.json",
      }),
      "--resumed",
    ],
    ...options,
    files: { "observed.json": JSON.stringify(payload), ...options.files },
  };
}

// A mismatch can hold without binding a turn. Worker spelling is evidence, while only a
// valid T3 thread ID can appear in a configure command. The alias stays in that command.
await runCases([
  observed("resumed T3 mismatches without an observed turn", "t3", snapshot, {
    oracleExitCode: 3,
  }),
  observed(
    "resumed Claude transcript mismatches without a turn",
    "claude",
    {
      type: "assistant",
      sessionId: "worker-1",
      message: { model: "claude-sonnet-5-5" },
    },
    { oracleExitCode: 3 },
  ),
  observed(
    "resumed Codex transcript mismatches without a turn",
    "codex",
    {
      type: "turn_context",
      payload: { model: "gpt-6-2-sol" },
    },
    { oracleExitCode: 3 },
  ),
  observed(
    "resumed matching settings still require a turn",
    "t3",
    {
      ...snapshot,
      model: "claude-opus-5-5",
    },
    { oracleExitCode: 1 },
  ),
  observed(
    "resumed partial matching settings still require a turn",
    "codex",
    {
      type: "turn_context",
      payload: { model: "claude-opus-5-5" },
    },
    { oracleExitCode: 1 },
  ),
  observed("resumed mismatch reuses the already bound turn", "t3", snapshot, {
    before: flags(),
    oracleExitCode: 3,
  }),
  observed(
    "resumed mismatch holds with neither a valid worker ID nor a turn",
    "t3",
    {
      ...snapshot,
      childThreadId: "worker one",
    },
    { oracleExitCode: 3, oracleOutput: pythonRegex("reconfigure the same thread") },
  ),
  observed(
    "resumed alias reconfiguration prefers the alias tier quirk",
    "t3",
    {
      ...snapshot,
      providerInstanceId: "work",
      childThreadId: "worker-1",
      childRunId: "run-1",
    },
    {
      files: {
        "assets.yaml": assets + "    aliases: [work]\n    effort_key: depth\n",
        "catalog.local.yaml": "quirks:\n  work:\n    t3_tier_option: customTier\n",
      },
      oracleExitCode: 3,
      oracleOutput: pythonRegex(String.raw`call t3_thread_configure.*"id":"customTier"`),
    },
  ),
  ...["worker one", "worker%ZZ"].map((childThreadId) =>
    observed(
      "resumed hold fingerprints worker " + childThreadId,
      "t3",
      {
        ...snapshot,
        childThreadId,
        childRunId: "run-1",
      },
      { oracleExitCode: 3, oracleOutput: pythonRegex("reconfigure the same thread") },
    ),
  ),
  ...[
    ["claudeAgent_extra", "[claudeAgent_extra]"],
    ["work", "{t3: [work]}"],
  ].map(([alias, aliases]) =>
    observed(
      "resumed T3 keeps alias and configures the pool via " + alias,
      "t3",
      {
        ...snapshot,
        providerInstanceId: alias,
        childThreadId: "worker-1",
        childRunId: "run-1",
      },
      {
        files: { "assets.yaml": assets + `    aliases: ${aliases}\n    effort_key: depth\n` },
        oracleExitCode: 3,
        oracleOutput: pythonRegex(String.raw`call t3_thread_configure.*"id":"depth"`),
      },
    ),
  ),
]);

const legacyBinding = lines(
  receipt(),
  receipt({ event: "select", worker_run: "run-1", worker: "worker-1" }),
);
const matching = { ...snapshot, model: "claude-opus-5-5" };
const replayedHold = observed(
  "resumed replay of a Python hold with a legacy binding",
  "t3",
  {
    ...snapshot,
    childRunId: "run-1",
    childThreadId: "worker-1",
  },
  { ledger: legacyBinding, oracleExitCode: 3 },
);
if (replayedHold.args === undefined) throw new Error("missing replay arguments");

await runCases([
  { ...replayedHold, before: replayedHold.args },
  observed(
    "legacy hold takes run and worker from the binding",
    "t3",
    {
      ...matching,
      effort: "xhigh",
    },
    { ledger: legacyBinding, oracleExitCode: 3 },
  ),
  observed(
    "legacy hold keeps the observed turn spelling and executed model",
    "t3",
    {
      ...matching,
      executedModel: "claude-sonnet-5-5",
      childRunId: "turn%253A01",
      childThreadId: "worker-1",
    },
    {
      ledger: lines(
        receipt(),
        receipt({ event: "select", worker_run: "turn:01", exact_run: false }),
      ),
      oracleExitCode: 3,
    },
  ),
  observed(
    "legacy hold with a provider discrepancy",
    "t3",
    {
      ...matching,
      providerInstanceId: "codex",
      childRunId: "run-1",
    },
    { ledger: legacyBinding, oracleExitCode: 3 },
  ),
  observed(
    "legacy hold with a tier discrepancy",
    "t3",
    {
      ...matching,
      serviceTier: "fast",
      childThreadId: "worker-1",
    },
    { ledger: legacyBinding, oracleExitCode: 3 },
  ),
  observed("exact binding omits the legacy marker from the hold", "t3", snapshot, {
    ledger: lines(receipt(), receipt({ event: "select", worker_run: "run-1", exact_run: true })),
    oracleExitCode: 3,
  }),
]);
