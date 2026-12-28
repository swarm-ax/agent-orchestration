import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { runDispatchCheck } from "./entry.ts";
import {
  assets,
  flags,
  lines,
  receipt,
  runCases,
  sandbox,
  type Case,
} from "./verdict-harness.process.test.ts";

const unconfigured = (
  name: string,
  provider: string,
  over: Partial<Omit<Case, "name">> = {},
  flagOver: Record<string, string | null> = {},
): Case => {
  const rung = `${provider}:claude-opus-5-5@high`;
  return {
    name,
    args: flags({ "--provider": provider, ...flagOver }),
    ledger: lines(
      receipt({
        rung,
        candidates: [rung],
        provider_instance: provider,
        score_breakdown: { [rung]: { capability: 2.0, measured_cost: [1, 2.5] } },
      }),
    ),
    ...over,
  };
};

const aliased = (value: string, over = ""): Record<string, string> => ({
  "assets.yaml": assets.replace("id: claude", `id: claude\n    aliases: ${value}${over}`),
});

const cases: Case[] = [
  unconfigured("provider alias resolves to its pool", "route_one", {
    files: aliased("[route_one]"),
  }),
  unconfigured(
    "observed alias of the pool on the receipt",
    "claude",
    { files: aliased("[route_one]") },
    { "--provider": "Route_One" },
  ),
  unconfigured("scoped alias without harness", "route_one", {
    files: aliased("{t3: [route_one]}"),
  }),
  unconfigured(
    "scoped alias with matching harness",
    "route_one",
    { files: aliased("{t3: route_one}") },
    { "--harness": "t3" },
  ),
  unconfigured(
    "scoped observed alias",
    "claude",
    { files: aliased("{t3: [route_one]}") },
    { "--provider": "route_one", "--harness": "t3" },
  ),
  unconfigured("unconfigured pool provider", "custom-pool"),
  unconfigured(
    "unconfigured pool provider with executed model",
    "custom-pool",
    {},
    { "--executed-model": "claude-opus-5-5-20260101" },
  ),
  unconfigured("unconfigured pool provider when assets has no providers key", "custom-pool", {
    files: { "assets.yaml": "version: 1\npreferences:\n  pay_per_use: never\n" },
  }),
  {
    name: "configured pool matched case-insensitively",
    args: flags({ "--provider": "claude" }),
    files: { "assets.yaml": assets.replace("id: claude", "id: Claude") },
  },
  {
    name: "configured pool matched case-insensitively from uppercase flag",
    args: flags({ "--provider": "CLAUDE" }),
    files: { "assets.yaml": assets.replace("id: claude", "id: Claude") },
  },
  unconfigured(
    "unconfigured pool with direct emergency grant",
    "custom-pool",
    {
      ledger: lines(
        receipt({
          rung: "custom-pool:claude-fable-5-2@high",
          candidates: ["custom-pool:claude-fable-5-2@high"],
          provider_instance: "custom-pool",
          score_breakdown: { "custom-pool:claude-fable-5-2@high": { capability: 2.0 } },
        }),
      ),
      files: { "assets.yaml": assets.replace("[codex:*]", "[claude-fable-5-2]") },
    },
    { "--model": "claude-fable-5-2" },
  ),
  unconfigured("unconfigured pool with avoided model defers", "custom-pool", {
    files: {
      "assets.yaml": assets.replace("never", "never\n  models:\n    avoid: [claude-opus-5-5]"),
    },
    defers: true,
    refused: true,
  }),
  unconfigured(
    "unconfigured pool with ungranted emergency model defers",
    "custom-pool",
    {
      ledger: lines(
        receipt({
          rung: "custom-pool:claude-fable-5-2@high",
          candidates: ["custom-pool:claude-fable-5-2@high"],
          provider_instance: "custom-pool",
          score_breakdown: { "custom-pool:claude-fable-5-2@high": { capability: 2.0 } },
        }),
      ),
      defers: true,
      refused: true,
    },
    { "--model": "claude-fable-5-2" },
  ),
  unconfigured(
    "unconfigured pool with mismatched casing defers",
    "custom-pool",
    { defers: true, refused: true },
    { "--provider": "Custom-Pool" },
  ),
  {
    name: "configured pool with pay_per_use matched case-insensitively defers",
    args: flags({ "--provider": "claude" }),
    files: {
      "assets.yaml": assets.replace("id: claude", "id: Claude") + "    pay_per_use: true\n",
    },
    defers: true,
    refused: true,
  },
  {
    name: "harness overlay defers",
    files: { "assets.yaml": assets + "harnesses:\n  t3: {}\n" },
    defers: true,
  },
];

await runCases(cases);

const pinned: [Case, string][] = [
  [
    unconfigured("alias of a metered pool", "route_one", {
      files: aliased("[route_one]", "\n    pay_per_use: true"),
    }),
    "metered pool",
  ],
  [
    unconfigured("malformed harness-scoped alias", "route_one", {
      files: aliased("{t3: 5}"),
    }),
    "provider aliases",
  ],
  [
    unconfigured(
      "wrong harness scope",
      "route_one",
      { files: aliased("{t3: [route_one]}") },
      { "--harness": "codex" },
    ),
    "provider aliases",
  ],
  [
    unconfigured(
      "unknown harness scope",
      "route_one",
      { files: aliased("{t3: [route_one]}") },
      { "--harness": "unknown" },
    ),
    "provider aliases",
  ],
  [
    unconfigured("duplicate alias", "route_one", {
      files: aliased("{t3: [route_one, route_one]}"),
    }),
    "provider aliases",
  ],
  [
    unconfigured("non-ASCII alias", "route_one", { files: aliased("{t3: [é]}") }),
    "provider aliases",
  ],
  [
    unconfigured("alias collides with pool", "route_one", { files: aliased("{t3: [claude]}") }),
    "provider aliases",
  ],
  [unconfigured("malformed aliases", "route_one", { files: aliased("5") }), "provider aliases"],
  [
    unconfigured("alias shared by two pools", "route_one", {
      files: {
        "assets.yaml": (aliased("[x]")["assets.yaml"] ?? "").replace(
          "providers:\n",
          "providers:\n  - id: other\n    aliases: [x]\n",
        ),
      },
    }),
    "provider aliases",
  ],
  [
    unconfigured("unconfigured pool with avoided model", "custom-pool", {
      files: {
        "assets.yaml": assets.replace("never", "never\n  models:\n    avoid: [claude-opus-5-5]"),
      },
    }),
    "avoided model",
  ],
  [
    unconfigured(
      "unconfigured pool with mismatched casing",
      "custom-pool",
      {},
      { "--provider": "Custom-Pool" },
    ),
    "provider or effort differs or needs approval",
  ],
  [
    unconfigured(
      "unconfigured pool with different observed provider",
      "custom-pool",
      {},
      { "--provider": "other-pool" },
    ),
    "provider or effort differs or needs approval",
  ],
  [
    {
      name: "configured pool with pay_per_use matched case-insensitively",
      args: flags({ "--provider": "claude" }),
      files: {
        "assets.yaml": assets.replace("id: claude", "id: Claude") + "    pay_per_use: true\n",
      },
    },
    "metered pool",
  ],
  [
    {
      name: "harness overlay",
      files: { "assets.yaml": assets + "harnesses:\n  t3: {}\n" },
    },
    "harness overlays",
  ],
];

for (const [spec, reason] of pinned) {
  await test(`dispatch-check pool defer reason: ${spec.name}`, () => {
    const base = realpathSync(mkdtempSync("/tmp/dispatch-pool-"));
    try {
      mkdirSync(join(base, "a"));
      const side = sandbox(spec, join(base, "a"));
      const actual = runDispatchCheck(spec.args ?? flags(), {
        cwd: side.cwd,
        assetsPath: side.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: side.work,
        env: side.env,
      });
      assert.equal(actual.status, "defer");
      assert.equal(actual.reason, reason);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
}
