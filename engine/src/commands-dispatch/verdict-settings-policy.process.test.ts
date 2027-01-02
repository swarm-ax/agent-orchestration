import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { assets, flags, lines, receipt, runCases } from "./verdict-harness.process.test.ts";

const emergencyReceipt = (rung: string) =>
  lines(
    receipt({
      rung,
      candidates: [rung],
      score_breakdown: { [rung]: { capability: 2.0, measured_cost: [1, 2.5] } },
    }),
  );

const withModels = (models: string) => assets.replace("[claude-opus-5-5]", `[${models}]`);
const withPref = (extra: string) =>
  assets.replace("  pay_per_use: never", `  pay_per_use: never\n${extra}`);
const meteredAsk =
  assets.replace("pay_per_use: never", "pay_per_use: ask") + "    pay_per_use: true\n";
const meteredNever = assets + "    pay_per_use: true\n";

await runCases([
  // 1. Model listed in preferences.models.avoid and pool/group policy: avoid
  {
    name: "preferences.models.avoid holds with model_policy",
    args: flags({ "--assets": "../home/assets.yaml" }),
    files: {
      "assets.yaml": withPref("  models:\n    avoid: [claude-opus-5-5]"),
    },
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(model_policy\)`),
  },
  {
    name: "pool policy avoid holds with provider_policy",
    files: { "assets.yaml": assets + "    policy: avoid\n" },
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(provider_policy\)`),
  },
  {
    name: "group policy avoid holds with provider_policy",
    files: {
      "assets.yaml":
        assets +
        "    groups:\n      - name: opus\n        policy: avoid\n        models: [claude-opus-5-5]\n",
    },
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(provider_policy\)`),
  },

  // 2. Emergency model or max/ultra effort without and with active approval
  {
    name: "emergency model without approval holds with approved_emergency",
    args: flags({ "--model": "claude-fable-5-2" }),
    ledger: emergencyReceipt("claude:claude-fable-5-2@high"),
    files: { "assets.yaml": withModels("claude-opus-5-5, claude-fable-5-2") },
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(approved_emergency\)`),
  },
  {
    name: "emergency model with active approval passes",
    args: flags({ "--model": "claude-fable-5-2" }),
    ledger: emergencyReceipt("claude:claude-fable-5-2@high"),
    files: {
      "assets.yaml": withModels("claude-opus-5-5, claude-fable-5-2").replace(
        "approved_emergency: [codex:*]",
        "approved_emergency: [claude-fable-5-2]",
      ),
    },
    oracleExitCode: 0,
    oracleOutput: pythonRegex(String.raw`dispatch-check: ok`),
  },
  {
    name: "emergency max effort on expected rung without approval holds",
    args: flags({ "--effort": "max" }),
    ledger: emergencyReceipt("claude:claude-opus-5-5@max"),
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(approved_emergency\)`),
  },
  {
    name: "emergency ultra effort observed on high rung without approval holds",
    args: flags({ "--effort": "ultra" }),
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(effort, approved_emergency\)`),
  },
  {
    name: "emergency max effort with active model@effort approval passes",
    args: flags({ "--effort": "max" }),
    ledger: emergencyReceipt("claude:claude-opus-5-5@max"),
    files: {
      "assets.yaml": assets.replace(
        "approved_emergency: [codex:*]",
        "approved_emergency: [claude-opus-5-5@max]",
      ),
    },
    oracleExitCode: 0,
    oracleOutput: pythonRegex(String.raw`dispatch-check: ok`),
  },
  {
    name: "emergency max effort with conditional when approval passes",
    args: flags({ "--effort": "max" }),
    ledger: emergencyReceipt("claude:claude-opus-5-5@max"),
    files: {
      "assets.yaml": assets.replace(
        "approved_emergency: [codex:*]",
        "approved_emergency:\n    - target: claude-opus-5-5@max\n      when:\n        role: [reviewer]",
      ),
    },
    oracleExitCode: 0,
    oracleOutput: pythonRegex(String.raw`dispatch-check: ok`),
  },

  // 3. Metered pay_per_use pool without and with approval
  {
    name: "metered pool under pay_per_use ask without approval holds",
    files: { "assets.yaml": meteredAsk },
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(pay_per_use\)`),
  },
  {
    name: "metered pool under pay_per_use ask with --pay-per-use-approved passes",
    args: [...flags(), "--pay-per-use-approved"],
    files: { "assets.yaml": meteredAsk },
    oracleExitCode: 0,
    oracleOutput: pythonRegex(String.raw`dispatch-check: ok`),
  },
  {
    name: "metered pool with --pay-per-use-approved resolves a held spend-approval gate",
    before: flags(),
    args: [...flags(), "--pay-per-use-approved"],
    files: { "assets.yaml": meteredAsk },
    oracleExitCode: 0,
    oracleOutput: pythonRegex(String.raw`dispatch-check: ok`),
  },
  {
    name: "metered pool under pay_per_use never holds even with --pay-per-use-approved",
    args: [...flags(), "--pay-per-use-approved"],
    files: { "assets.yaml": meteredNever },
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(pay_per_use\)`),
  },
  {
    name: "metered pool under ask with --pay-per-use-approved still holds on effort mismatch",
    args: [...flags({ "--effort": "xhigh" }), "--pay-per-use-approved"],
    files: { "assets.yaml": meteredAsk },
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(effort, pay_per_use\)`),
  },

  // 4. Observed provider or effort differing from receipt rung
  {
    name: "different observed provider holds and matches action line",
    args: flags({ "--provider": "codex" }),
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(provider\)`),
  },
  {
    name: "higher observed effort holds and matches action line",
    args: flags({ "--effort": "xhigh" }),
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(effort\)`),
  },
  {
    name: "lower observed effort holds with effort_edit action line",
    args: flags({ "--effort": "low", "--assets": "../home/assets.yaml" }),
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`model_efforts\[claude-opus-5-5\]: \[low\]`),
  },
  {
    name: "observed extra-high effort alias matches xhigh receipt natively",
    args: flags({ "--effort": "extra-high" }),
    ledger: emergencyReceipt("claude:claude-opus-5-5@xhigh"),
    oracleExitCode: 0,
    oracleOutput: pythonRegex(String.raw`dispatch-check: ok`),
  },
  {
    name: "observed extra-high effort alias with resolved unrelated avoid passes natively",
    args: flags({ "--effort": "extra-high" }),
    ledger: emergencyReceipt("claude:claude-opus-5-5@xhigh"),
    files: {
      "assets.yaml": withPref("  models:\n    avoid: [gpt-6-2-sol]"),
    },
    oracleExitCode: 0,
    oracleOutput: pythonRegex(String.raw`dispatch-check: ok`),
  },

  // 5. Negative/control cases: remaining unported sub-cases defer with zero writes
  {
    name: "unresolved model in preferences.models.avoid defers with zero writes",
    args: flags({ "--effort": "xhigh" }),
    files: {
      "assets.yaml": withPref("  models:\n    avoid: [unlisted-custom-model]"),
    },
    defers: true,
    oracleExitCode: 3,
  },
  {
    name: "observed extra-high alias with unresolved avoid entry defers with zero writes",
    args: flags({ "--effort": "extra-high" }),
    ledger: emergencyReceipt("claude:claude-opus-5-5@xhigh"),
    files: {
      "assets.yaml": withPref("  models:\n    avoid: [unlisted-custom-model]"),
    },
    defers: true,
    oracleExitCode: 0,
  },
  {
    name: "approved metered pool with unresolved avoid entry defers with zero writes",
    args: [...flags(), "--pay-per-use-approved"],
    files: {
      "assets.yaml": meteredAsk.replace(
        "  pay_per_use: ask",
        "  pay_per_use: ask\n  models:\n    avoid: [unlisted-custom-model]",
      ),
    },
    defers: true,
    oracleExitCode: 0,
  },
  {
    name: "timed approved_emergency grant defers with zero writes",
    args: flags({ "--effort": "max" }),
    ledger: emergencyReceipt("claude:claude-opus-5-5@max"),
    files: {
      "assets.yaml": assets.replace(
        "approved_emergency: [codex:*]",
        'approved_emergency:\n    - target: claude-opus-5-5@max\n      until: "2027-01-01T00:00:00+00:00"',
      ),
    },
    defers: true,
    oracleExitCode: 0,
  },
  {
    name: "mismatch with --observed and no --resumed defers with zero writes",
    args: flags({
      "--provider": null,
      "--model": null,
      "--effort": null,
      "--service-tier": null,
      "--observed": "seen.json",
    }),
    prepare: (repo) => {
      writeFileSync(
        join(repo.work, "seen.json"),
        JSON.stringify({
          provider: "claude",
          model: "claude-opus-5-5",
          effort: "xhigh",
          service_tier: "default",
          childRunId: "run-1",
          taskId: "task-1",
        }),
      );
    },
    defers: true,
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`call task_cancel`),
  },
]);
