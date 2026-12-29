import { pythonRegex } from "../parity/regex.ts";
import { assets, flags, lines, receipt, ref, runCases } from "./verdict-harness.process.test.ts";

// Answered: ordinary hold, resumed hold, effort edit, held pass and held override.
// Deferred: malformed gate index. Never bind a mismatch, change assets, or run a T3 command.
// Unverified observations never update a held gate. Deferred routes never write or print.
const high = flags({ "--effort": "xhigh" });
const low = flags({ "--effort": "low", "--assets": "../home/assets.yaml" });

const expected = flags({ "--selection": null, "--expected": "claude:claude-opus-5-5@high" });
const index = (inputs: string | null) =>
  JSON.stringify({
    [`dispatch-check:r/${ref}`]: {
      gate: "dispatch-check",
      ref: `r/${ref}`,
      reason: "settings-mismatch",
      inputs,
      grants: {},
      retry_after: null,
      followups: [],
    },
  });

await runCases([
  { name: "B1a higher effort control", args: high, oracleExitCode: 3 },
  {
    name: "B1b resumed hold",
    args: [...high, "--resumed"],
    oracleOutput: pythonRegex("reconfigure the same thread"),
  },
  {
    name: "B1b lower effort edit",
    args: low,
    oracleOutput: pythonRegex("adjust the list to what the harness accepts"),
  },
  {
    name: "B1b verified selection clears the held gate",
    before: high,
    oracleExitCode: 0,
  },
  {
    name: "B1b verified expected settings resolve before writing the observation",
    before: flags({
      "--selection": null,
      "--expected": "claude:claude-opus-5-5@high",
      "--effort": "xhigh",
    }),
    args: expected,
  },
  {
    name: "B1b removed index at the gate lock",
    before: high,
    atGateLock: null,
  },
  {
    name: "B1b index replaced at the gate lock",
    before: high,
    atGateLock: index(null),
  },
  {
    name: "B1b repeated mismatch records no duplicate gate transition",
    before: high,
    args: high,
    oracleExitCode: 3,
  },
  {
    name: "B1b unverified selection leaves the matching gate held",
    before: high,
    args: flags({ "--service-tier": null }),
  },
  {
    name: "B1b resumed spend denial selects again",
    args: [...flags(), "--resumed"],
    ledger: lines(receipt({ service_tier: "fast" })),
    oracleOutput: pythonRegex("rerun select before reconfiguring"),
  },
  {
    name: "B1b resumed T3 worker gets both configuration options",
    args: [
      ...flags({
        "--selection": null,
        "--expected": "codex:gpt-6.2-sol@medium",
        "--provider": null,
        "--model": null,
        "--effort": null,
        "--service-tier": null,
        "--worker-run": null,
        "--observed": "../home/observed.json",
        "--assets": "../home/assets.yaml",
      }),
      "--resumed",
    ],
    files: {
      "observed.json": JSON.stringify({
        childThreadId: "worker-1",
        providerInstanceId: "codex",
        model: "gpt-6-2-sol",
        options: [
          { id: "reasoningEffort", value: "low" },
          { id: "serviceTier", value: "default" },
        ],
      }),
    },
    oracleOutput: pythonRegex("call t3_thread_configure"),
  },
  {
    name: "B1b lower effort with a canonical per-model list already in place",
    args: low,
    files: { "assets.yaml": assets + "    model_efforts:\n      claude-opus-5-5: [low]\n" },
    oracleOutput: pythonRegex("is already"),
  },
  {
    name: "B1b lower effort renames an aliased per-model list",
    args: low,
    files: { "assets.yaml": assets + "    model_efforts:\n      CLAUDE-OPUS-5-5: [low]\n" },
    oracleOutput: pythonRegex("rename providers"),
  },
  {
    name: "B1b second candidate in a single-model pool uses per-model efforts",
    args: low,
    files: {
      "assets.yaml": assets.replace(
        "models: [claude-opus-5-5]",
        "groups:\n      - models: [claude-opus-5-5]",
      ),
    },
    ledger: lines(
      receipt({
        candidates: ["claude:claude-opus-5-5@high", "claude:claude-sonnet-4-6@high"],
        score_breakdown: {
          "claude:claude-opus-5-5@high": { capability: 2.0, measured_cost: [1, 2.5] },
          "claude:claude-sonnet-4-6@high": { capability: 1.0, measured_cost: [1, 2.5] },
        },
      }),
    ),
    oracleOutput: pythonRegex("model_efforts"),
  },
  {
    name: "B1b malformed index still defers",
    files: { "ledger.jsonl.gates.json": "{" },
    defers: true,
  },
]);
