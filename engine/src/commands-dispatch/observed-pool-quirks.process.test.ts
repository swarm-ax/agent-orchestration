import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  assets,
  lines,
  NOW,
  receipt,
  ref,
  runCases,
  type Case,
  type Checkout,
} from "./verdict-harness.process.test.ts";

const observed = (
  provider: string,
  extra: Record<string, unknown> = {},
  options: Record<string, unknown>[] = [
    { id: "effort", value: "high" },
    { id: "fastMode", value: false },
  ],
): ((repo: Checkout) => void) => {
  const body = JSON.stringify({
    providerInstanceId: provider,
    model: "claude-opus-5-5",
    options,
    childRunId: "run-1",
    ...extra,
  });
  return (repo) => writeFileSync(join(repo.work, "seen.json"), body);
};

const args = (harness = "t3"): string[] => [
  "--ref",
  ref,
  "--selection",
  "sel-1",
  "--now",
  NOW,
  "--harness",
  harness,
  "--observed",
  "seen.json",
];

const poolReceipt = (provider: string): string => {
  const rung = `${provider}:claude-opus-5-5@high`;
  return lines(
    receipt({
      rung,
      candidates: [rung],
      provider_instance: provider,
      score_breakdown: { [rung]: { capability: 2.0, measured_cost: [1, 2.5] } },
    }),
  );
};

const poolAssets = (id: string, body: string): string => `version: 1
preferences:
  pay_per_use: never
providers:
  - id: ${id}
    models: [claude-opus-5-5]
${body}`;

const cases: Case[] = [
  {
    name: "missing tier advisory keeps the childThreadId worker",
    args: args(),
    ledger: poolReceipt("work"),
    files: { "assets.yaml": poolAssets("work", "    probe:\n      kind: claude\n") },
    prepare: observed("work", { childThreadId: "thread-1", executedModel: "claude-opus-5-5" }, [
      { id: "effort", value: "high" },
    ]),
  },
  {
    name: "missing tier advisory keeps the threadId worker",
    args: args(),
    ledger: poolReceipt("work"),
    files: { "assets.yaml": poolAssets("work", "    probe:\n      kind: claude\n") },
    prepare: observed("work", { threadId: "thread-1", executedModel: "claude-opus-5-5" }, [
      { id: "effort", value: "high" },
    ]),
  },
  {
    name: "pool with probe answers natively",
    args: args(),
    ledger: poolReceipt("work"),
    files: {
      "assets.yaml": poolAssets("work", "    probe:\n      kind: claude\n"),
    },
    prepare: observed("work"),
  },
  {
    name: "pool with groups answers natively",
    args: args(),
    ledger: poolReceipt("claude"),
    files: {
      "assets.yaml": poolAssets(
        "claude",
        "    groups:\n      - name: opus\n        models: [claude-opus-5-5]\n        policy: normal\n",
      ),
    },
    prepare: observed("claude"),
  },
  {
    name: "pool with family answers natively",
    args: args(),
    ledger: poolReceipt("custom"),
    files: {
      "assets.yaml": poolAssets("custom", "    family: anthropic\n"),
    },
    prepare: observed("custom"),
  },
  {
    name: "pool with policy avoid defers cleanly",
    args: args(),
    ledger: poolReceipt("claude"),
    files: {
      "assets.yaml": poolAssets("claude", "    policy: avoid\n"),
    },
    prepare: observed("claude"),
    defers: true,
    refused: true,
  },
  {
    name: "pool with pay_per_use true defers cleanly",
    args: args(),
    ledger: poolReceipt("claude"),
    files: {
      "assets.yaml": poolAssets("claude", "    pay_per_use: true\n"),
    },
    prepare: observed("claude"),
    defers: true,
    refused: true,
  },
  {
    name: "pool with pay_per_use false answers natively",
    args: args(),
    ledger: poolReceipt("claude"),
    files: {
      "assets.yaml": poolAssets("claude", "    pay_per_use: false\n"),
    },
    prepare: observed("claude"),
  },
  {
    name: "pool with probe and custom effort_key answers natively",
    args: args(),
    ledger: poolReceipt("work"),
    files: {
      "assets.yaml": poolAssets(
        "work",
        "    probe:\n      kind: claude\n    effort_key: customEffort\n",
      ),
    },
    prepare: observed("work", {}, [
      { id: "customEffort", value: "high" },
      { id: "fastMode", value: false },
    ]),
  },
  {
    name: "custom quirk under probe kind",
    args: args(),
    ledger: poolReceipt("work"),
    files: {
      "assets.yaml": poolAssets("work", "    probe:\n      kind: claude\n"),
      "catalog.local.yaml":
        "quirks:\n  claude:\n    t3_tier_option: fastMode\n    standard_service_tiers: [default, standard, auto, calm]\n",
    },
    prepare: observed("work", { serviceTier: "calm" }),
  },
  {
    name: "custom quirk under family",
    args: args(),
    ledger: poolReceipt("custom"),
    files: {
      "assets.yaml": poolAssets("custom", "    family: anthropic\n"),
      "catalog.local.yaml":
        "quirks:\n  anthropic:\n    t3_tier_option: fastMode\n    standard_service_tiers: [default, standard, auto, calm]\n",
    },
    prepare: observed("custom", { serviceTier: "calm" }),
  },
  {
    name: "custom quirk under pool id",
    args: args(),
    ledger: poolReceipt("work"),
    files: {
      "assets.yaml": poolAssets("work", "    probe:\n      kind: claude\n"),
      "catalog.local.yaml":
        "quirks:\n  work:\n    t3_tier_option: fastMode\n    standard_service_tiers: [default, standard, auto, calm]\n",
    },
    prepare: observed("work", { serviceTier: "calm" }),
  },
  {
    name: "custom quirk under alias",
    args: args(),
    ledger: poolReceipt("work"),
    files: {
      "assets.yaml": poolAssets(
        "work",
        "    aliases: [work_alias]\n    probe:\n      kind: claude\n",
      ),
      "catalog.local.yaml":
        "quirks:\n  work_alias:\n    t3_tier_option: fastMode\n    standard_service_tiers: [default, standard, auto, calm]\n",
    },
    prepare: observed("work_alias", { serviceTier: "calm" }),
  },
  {
    name: "a quoted backend key can set the tier option before the driver family",
    args: [...args(), "--worker-run", "run-1", "--repo-dir", "."],
    ledger: poolReceipt("work"),
    files: {
      "assets.yaml": poolAssets("work", '    probe: {kind: "claude:team"}\n'),
      "catalog.local.yaml": `quirks:
  "claude:team": {t3_tier_option: serviceTier, standard_service_tiers: [default, calm]}
`,
    },
    prepare: observed("work", {}, [
      { id: "effort", value: "high" },
      { id: "fastMode", value: true },
      { id: "serviceTier", value: "calm" },
    ]),
  },
  {
    name: "scalar-looking and unrelated quirk keys are ordinary catalog strings",
    args: [...args(), "--worker-run", "run-1"],
    ledger: poolReceipt("9pool"),
    files: {
      "assets.yaml": poolAssets("9pool", "    probe: {kind: 'true'}\n"),
      "catalog.local.yaml": `quirks:
  true: {t3_tier_option: serviceTier}
  9pool: {standard_service_tiers: [default, calm]}
  "*": {standard_service_tiers: [fast]}
`,
    },
    prepare: observed("9pool", {}, [
      { id: "effort", value: "high" },
      { id: "serviceTier", value: "calm" },
    ]),
  },
  {
    name: "a custom tier option is a catalog string",
    args: args(),
    ledger: poolReceipt("work"),
    files: {
      "assets.yaml": poolAssets("work", "    probe: {kind: claude}\n"),
      "catalog.local.yaml": `quirks:
  work: {t3_tier_option: customTier, standard_service_tiers: [default, calm]}
`,
    },
    prepare: observed("work", {}, [
      { id: "effort", value: "high" },
      { id: "fastMode", value: true },
      { id: "customTier", value: "calm" },
    ]),
  },
  {
    name: "a canonical quirk wins before a pool family that needs Python",
    args: args(),
    ledger: poolReceipt("work"),
    files: {
      "assets.yaml": poolAssets("work", "    aliases: [worker]\n    family: 'Équipe'\n"),
      "catalog.local.yaml": `quirks:
  work: {t3_tier_option: fastMode, standard_service_tiers: [default, calm]}
`,
    },
    prepare: observed("worker", { serviceTier: "calm" }),
  },
  {
    name: "a canonical pool that excludes default still defers",
    args: args(),
    ledger: poolReceipt("work"),
    files: {
      "assets.yaml": poolAssets("work", "    aliases: [worker]\n    probe: {kind: claude}\n"),
      "catalog.local.yaml": `quirks:
  worker: {standard_service_tiers: [default, calm]}
  work: {standard_service_tiers: [calm]}
`,
    },
    prepare: observed("worker", { serviceTier: "calm" }),
    defers: true,
    refused: true,
  },
  {
    name: "a mapping probe kind still defers before a direct observed tier is accepted",
    args: args(),
    ledger: poolReceipt("work"),
    files: { "assets.yaml": poolAssets("work", "    probe: {kind: {backend: claude}}\n") },
    prepare: observed("work", { serviceTier: "default" }),
    defers: true,
    refused: true,
  },
  {
    name: "non-standard service tier defers cleanly",
    args: args(),
    ledger: poolReceipt("work"),
    files: {
      "assets.yaml": poolAssets("work", "    probe:\n      kind: claude\n"),
      "catalog.local.yaml":
        "quirks:\n  work:\n    standard_service_tiers: [default, standard, auto]\n",
    },
    prepare: observed("work", { serviceTier: "turbo" }),
    defers: true,
    refused: true,
  },
  {
    name: "plain pool baseline",
    args: args(),
    files: { "assets.yaml": assets },
    prepare: observed("claude"),
  },
  {
    name: "missing service tier with effort option answers unverified",
    args: args(),
    ledger: poolReceipt("work"),
    files: {
      "assets.yaml": poolAssets("work", "    probe:\n      kind: claude\n"),
    },
    prepare: observed("work", {}, [{ id: "effort", value: "high" }]),
  },
  {
    name: "missing service tier with reasoningEffort option answers unverified",
    args: args(),
    ledger: lines(
      receipt({
        rung: "codex-work:gpt-6-2-sol@high",
        candidates: ["codex-work:gpt-6-2-sol@high"],
        provider_instance: "codex-work",
        score_breakdown: {
          "codex-work:gpt-6-2-sol@high": { capability: 2.0, measured_cost: [1, 2.5] },
        },
      }),
    ),
    files: {
      "assets.yaml": `version: 1
preferences:
  pay_per_use: never
providers:
  - id: codex-work
    probe:
      kind: codex
    models: [gpt-6-2-sol]
`,
    },
    prepare: (repo) =>
      writeFileSync(
        join(repo.work, "seen.json"),
        JSON.stringify({
          providerInstanceId: "codex-work",
          model: "gpt-6-2-sol",
          options: [{ id: "reasoningEffort", value: "high" }],
          childRunId: "run-1",
        }),
      ),
  },
  {
    name: "missing service tier with thought_level option answers natively",
    args: args(),
    ledger: lines(
      receipt({
        rung: "ag-work:gemini-4-neon@high",
        candidates: ["ag-work:gemini-4-neon@high"],
        provider_instance: "ag-work",
        score_breakdown: {
          "ag-work:gemini-4-neon@high": { capability: 2.0, measured_cost: [1, 2.5] },
        },
      }),
    ),
    files: {
      "assets.yaml": `version: 1
preferences:
  pay_per_use: never
providers:
  - id: ag-work
    probe:
      kind: antigravity
    models: [gemini-4-neon]
`,
    },
    prepare: (repo) =>
      writeFileSync(
        join(repo.work, "seen.json"),
        JSON.stringify({
          providerInstanceId: "ag-work",
          model: "gemini-4-neon",
          options: [{ id: "thought_level", value: "high" }],
          childRunId: "run-1",
        }),
      ),
  },
  {
    name: "the flags path answers natively without pool quirks",
    args: [
      "--ref",
      ref,
      "--selection",
      "sel-1",
      "--now",
      NOW,
      "--provider",
      "work",
      "--model",
      "claude-opus-5-5",
      "--effort",
      "high",
      "--harness",
      "t3",
      "--worker-run",
      "run-1",
    ],
    ledger: poolReceipt("work"),
    files: {
      "assets.yaml": poolAssets("work", "    probe:\n      kind: claude\n"),
    },
  },
  {
    name: "the flags path keeps a pool that excludes default with Python",
    args: [
      "--ref",
      ref,
      "--selection",
      "sel-1",
      "--now",
      NOW,
      "--provider",
      "work",
      "--model",
      "claude-opus-5-5",
      "--effort",
      "high",
      "--harness",
      "t3",
      "--worker-run",
      "run-1",
    ],
    ledger: poolReceipt("work"),
    files: {
      "assets.yaml": poolAssets("work", "    probe:\n      kind: claude\n"),
      "catalog.local.yaml": "quirks:\n  work:\n    standard_service_tiers: [calm]\n",
    },
    defers: true,
    refused: true,
  },
  {
    name: "an executed model suffixed with the receipt effort names the same model",
    args: args(),
    ledger: poolReceipt("claude"),
    files: { "assets.yaml": assets },
    prepare: observed("claude", { executedModel: "claude-opus-5-5-high" }),
  },
  {
    name: "a suffix in place of a reported effort stays with Python",
    args: args(),
    ledger: poolReceipt("claude"),
    files: { "assets.yaml": assets },
    prepare: observed("claude", { executedModel: "claude-opus-5-5-high" }, [
      { id: "fastMode", value: false },
    ]),
    defers: true,
  },
  {
    name: "an executed model suffixed with another effort stays with Python",
    args: args(),
    ledger: poolReceipt("claude"),
    files: { "assets.yaml": assets },
    prepare: observed("claude", { executedModel: "claude-opus-5-5-medium" }),
    defers: true,
    refused: true,
  },
  {
    name: "a matching suffix does not override another reported effort",
    args: args(),
    ledger: poolReceipt("claude"),
    files: { "assets.yaml": assets },
    prepare: observed("claude", { executedModel: "claude-opus-5-5-high" }, [
      { id: "effort", value: "medium" },
      { id: "fastMode", value: false },
    ]),
    defers: true,
    refused: true,
  },
];

await runCases(cases);
