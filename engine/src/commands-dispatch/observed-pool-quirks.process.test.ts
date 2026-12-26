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
];

await runCases(cases);
