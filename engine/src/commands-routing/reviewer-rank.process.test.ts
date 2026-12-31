// Differential of `rankReviewer` over sandboxed pools against the reviewer Python picks: its lines,
// its action and the receipt fields. No command reaches it yet, so this test is its only caller.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { families, usableModels } from "../reviewer-selection/entry.ts";
import { rankReviewer, type Pick } from "./reviewer-rank.ts";
import { loadSelectHost } from "./select-host.ts";
import { guarded, handled } from "./types.ts";

const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const OPUS = "claude:claude-opus-5-5";
const SONNET = "claude:claude-sonnet-5-5";
const SOL = "codex:gpt-6-2-sol";

type Case = {
  name: string;
  offers: string[];
  pools?: string[];
  preferences?: string[];
  risk?: string;
  implementer?: string;
  ledger?: object[];
  forSelect?: boolean;
};

const stamp = (hours: number): string =>
  `${new Date(Date.now() + hours * 3_600_000).toISOString().slice(0, 19)}+00:00`;
const pool = (id: string, ...lines: string[]): string[] => [
  `  - id: ${id}`,
  ...(lines.some((line) => line.startsWith("status:")) ? [] : ["    status: ok"]),
  ...lines.map((line) => `    ${line}`),
];
const spare = [
  "windows:",
  `  - {window: 5h, used_percent: 20, resets_at: "${stamp(0.5)}", observed_at: "${stamp(-0.1)}"}`,
];

/** A cooldown of the Codex model, then its success logged under the pool's alias. */
const closedByAlias = [
  { event: "capacity", provider: "codex", ts: stamp(-0.02), until: stamp(1) },
  { event: "complete", provider: "cx", ts: stamp(-0.01), outcome: "ok" },
].map((row) => ({ ...row, model: "gpt-6-2-sol" }));
const goneByHand = pool("gm", "manual_reset: true", "status: exhausted");

const FABLE = "claude:claude-fable-5-2";
const granted = (...grants: [string, string][]): string[] => [
  "approved_emergency:",
  ...grants.map(([target, when]) => `  - {target: ${target}, when: ${when}}`),
];
const HARD = "{complexity: [hard, frontier], risk: [high]}";

const picked: Case[] = [
  ...["legacy", "advisory", "on"].map((mode) => ({
    name: "tracked " + mode,
    offers: [SOL, "second:gpt-6-2-sol"],
    pools: [...pool("codex"), ...pool("second", ...spare)],
    preferences: [`quota: {pacing: ${mode}}`, "select: {tie_margin: 0.25, pace_margin_pct: 12}"],
  })),

  {
    name: "over pace counts once in the receipt",
    offers: [SOL, "second:gpt-6-2-sol"],
    pools: [
      ...pool(
        "codex",
        `windows: [{window: 5h, used_percent: 50, resets_at: "${stamp(4)}", observed_at: "${stamp(-0.1)}"}]`,
      ),
      ...pool("second", ...spare),
    ],
  },
  {
    name: "flat pace note at high risk",
    offers: [OPUS],
    risk: "high",
    pools: pool(
      "claude",
      `windows: [{window: 5h, used_percent: 70, resets_at: "${stamp(4)}", observed_at: "${stamp(-0.1)}"}]`,
    ),
  },

  { name: "another family", offers: [OPUS, SOL] },
  { name: "another model of the family", offers: [OPUS, SONNET] },
  { name: "the author's model alone", offers: [OPUS] },
  {
    name: "an exhausted pool and group count in the mask",
    offers: [SOL, OPUS, SONNET],
    pools: pool(
      "claude",
      "groups:",
      "  - {name: s, models: [claude-sonnet-5-5], status: exhausted}",
    ).concat(pool("codex", "status: exhausted")),
  },
  {
    name: "a provider alias names its pool",
    offers: ["claudeAgent:claude-opus-5-5"],
    pools: pool("claude", "aliases: [claudeAgent]"),
  },
  {
    name: "spare capacity near a reset",
    offers: [SOL],
    pools: pool("codex", ...spare),
  },
  {
    name: "a standing approval of another model's effort",
    offers: [SOL, FABLE],
    preferences: ["approved_emergency:", "  - claude-opus-5-5@max"],
  },
  {
    name: "a grant that lets an emergency model in",
    offers: [FABLE, SOL],
    preferences: granted(["claude-fable-5-2", "{complexity: [standard]}"]),
  },
  {
    name: "a standing approval",
    offers: [OPUS, SOL],
    preferences: ["approved_emergency:", "  - claude-opus-5-5@max"],
  },
  { name: "high risk", offers: [OPUS, SOL], risk: "high" },
  {
    name: "a grant for an offered model does not cover this call",
    offers: [FABLE, SOL],
    preferences: granted(["claude-fable-5-2", HARD]),
  },
  {
    name: "grants for the author's model and an offer note in the order Python reads them",
    offers: [FABLE, SOL],
    preferences: granted(
      ["claude-fable-5-2", "{risk: [medium, high]}"],
      ["claude-opus-5-5@max", "{complexity: [frontier]}"],
      ["claude-fable-5-2", HARD],
    ),
  },
  {
    name: "a grant for a model of an exhausted pool",
    offers: [FABLE, SOL],
    pools: [...pool("claude", "status: exhausted"), ...pool("codex")],
    preferences: granted(["claude-fable-5-2", HARD]),
  },
  {
    name: "a success under a pool alias closes its cooldown",
    offers: [SOL, SONNET],
    pools: [...pool("claude"), ...pool("codex", "aliases: [cx]")],
    ledger: closedByAlias,
  },
  {
    name: "an offer that may not review counts nowhere",
    offers: [SOL, "gm:gemini-pro-orchestrator-neon"],
    implementer: "gemini-4-neon",
    pools: [...pool("codex"), ...pool("gm", "status: exhausted")],
  },
  {
    name: "a pool that may go fast reports no spare capacity",
    offers: [SOL],
    pools: pool("codex", "service_tier: fast-when-approved", ...spare),
  },
  { name: "a reserve pool", offers: [SOL], pools: pool("codex", "policy: preserve") },
];

const left: [Case, string][] = [
  [{ name: "no reviewer", offers: [] }, "no reviewer meets the tier"],
  [
    {
      name: "a reserve pick for a caller that prints no pick notes",
      offers: [SOL],
      pools: pool("codex", "policy: preserve"),
      forSelect: false,
    },
    "a reserve pick",
  ],
  [
    {
      name: "a vendor route for a caller that is not select",
      offers: [SOL, "mystery:vendor/claude-opus-5-5"],
      forSelect: false,
    },
    "model route needs Python",
  ],
  [
    { name: "a fast pool", offers: [SOL], pools: pool("codex", "service_tier: fast") },
    "a fast service tier",
  ],
  [
    {
      name: "a grant on the role",
      offers: [SOL],
      preferences: granted(["claude-opus-5-5@max", "{role: [implementer]}"]),
    },
    "a grant condition",
  ],
  [
    {
      name: "a grant for a pool's models",
      offers: [SOL],
      preferences: granted(['"claude:*"', HARD]),
    },
    "a conditional grant target",
  ],
  [
    {
      name: "a manual reset over an offer that may not review",
      offers: [SOL, "gm:gemini-pro-orchestrator-neon"],
      implementer: "gemini-4-neon",
      pools: [...pool("codex"), ...goneByHand],
    },
    "a manual reset may be offered",
  ],
  [
    { name: "instance caps", offers: [SOL], pools: pool("codex", "max_concurrent: 2") },
    "instance caps",
  ],
  [
    {
      name: "a pending grant",
      offers: [SOL],
      preferences: ["approved_emergency:", "  - {target: claude-opus-5-5@max, until: next-reset}"],
    },
    "a pending grant",
  ],
];

const assets = (spec: Case): string =>
  [
    "version: 1",
    "providers:",
    ...(spec.pools ?? [...pool("claude"), ...pool("codex")]),
    ...(spec.preferences === undefined ? [] : ["preferences:"]),
    ...(spec.preferences ?? []).map((line) => `  ${line}`),
    "",
  ].join("\n");

function within(spec: Case, run: (home: string, rank: () => Pick | string) => void): void {
  const home = mkdtempSync(join(tmpdir(), "reviewer-rank-"));
  try {
    const path = join(home, "assets.yaml");
    writeFileSync(path, assets(spec));
    const rows = (spec.ledger ?? []).map((row) => `${JSON.stringify(row)}\n`);
    writeFileSync(join(home, "ledger.jsonl"), rows.join(""));
    run(home, () => {
      let pick: Pick | undefined;
      const out = guarded(() => {
        const env = { cwd: home, assetsPath: path, repoRoot: "", env: {} };
        const call = {
          available: spec.offers,
          implementer: spec.implementer ?? "claude-opus-5-5",
          complexity: "standard",
          risk: spec.risk ?? "low",
          forSelect: spec.forSelect ?? true,
        };
        pick = rankReviewer(call, loadSelectHost(env));
        return handled(0, []);
      });
      if (pick !== undefined) return pick;
      return out.kind === "defer" ? out.reason : out.stdout;
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function python(spec: Case, home: string) {
  const argv = ["-I", orch, "select", "--role", "reviewer", "--implementer"].concat(
    spec.implementer ?? "claude-opus-5-5",
    ["--complexity", "standard", "--risk", spec.risk ?? "low"],
    ["--available", spec.offers.join(","), "--ref", "item-1", "--repo", "orchard"],
    ["--run-id", "auto"],
  );
  const run = spawnSync("python3", argv, {
    cwd: home,
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"],
      HOME: home,
      AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
      PYTHONDONTWRITEBYTECODE: "1",
      _AO_HANDED_OFF: "1",
    },
  });
  const rows = readFileSync(join(home, "ledger.jsonl"), "utf8").trim().split("\n");
  const receipt = rows
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .findLast((row) => row["event"] === "select-receipt");
  return { lines: run.stdout.split("\n"), status: run.status, receipt };
}

const plain = (found: Pick["scoreBreakdown"]) =>
  [...found].map(([rung, one]) => [
    rung,
    Object.fromEntries(
      [...one].map(([key, value]) => [
        key,
        typeof value === "object" && value !== null && "value" in value ? value.value : value,
      ]),
    ),
  ]);

for (const spec of picked)
  void test(`picks as Python does: ${spec.name}`, () => {
    within(spec, (home, rank) => {
      const got = rank();
      assert.ok(typeof got !== "string", JSON.stringify(got));
      const want = python(spec, home);
      assert.equal(want.status, 0, want.lines.join("\n"));
      const action = want.lines.findLast((line) => line.startsWith("action: ")) ?? "";
      assert.ok(action.startsWith(`action: ${got.action}`), `${action}\n${got.action}`);
      const fresh = "; use a fresh review context";
      assert.equal(got.action.endsWith(fresh), action.includes(fresh), action);
      const shown = want.lines.filter((line) =>
        ["[note]", "advisory: quota", "note: grant", "note: over pace"].some((at) =>
          line.startsWith(at),
        ),
      );
      assert.deepEqual(got.notes, shown);
      const receipt = want.receipt ?? {};
      assert.deepEqual(
        {
          rung: got.rung,
          pool: got.poolId,
          tier: got.serviceTier,
          candidates: got.candidates,
          scores: plain(got.scoreBreakdown),
          mask: [...got.quotaReasonMask],
          provisional: got.provisional,
        },
        {
          rung: receipt["rung"],
          pool: receipt["provider_instance"],
          tier: receipt["service_tier"],
          candidates: receipt["candidates"],
          scores: Object.entries(receipt["score_breakdown"] as object),
          mask: Object.entries(receipt["quota_reason_mask"] as object),
          provisional: receipt["provisional"],
        },
      );
    });
  });

for (const [spec, reason] of left)
  void test(`left to Python: ${spec.name}`, () => {
    within(spec, (_home, rank) => {
      assert.equal(rank(), reason);
    });
  });

for (const target of ["route", "codex"])
  for (const provider of ["route", "codex"])
    void test(`select rejects same-family fallback with ${target}:* and ${provider} offer`, () => {
      const spec = {
        name: "emergency cross-family reviewer",
        offers: [OPUS, provider + ":gpt-6-3-astra"],
        implementer: "claude-opus-5-5",
        risk: "high",
        pools: pool("codex", "aliases: [route]").concat(pool("claude")),
        preferences: [`approved_emergency: ["${target}:*"]`],
      };
      within(spec, (home, rank) => {
        const got = rank();
        assert.ok(typeof got !== "string", JSON.stringify(got));
        const want = python(spec, home);
        assert.equal(want.status, 0, want.lines.join("\n"));
        assert.equal(got.rung, want.receipt?.["rung"]);
        assert.ok(got.rung.includes(":gpt-6-3-astra@"));
        const {
          catalog,
          assets: given,
          now,
        } = loadSelectHost({
          cwd: home,
          assetsPath: join(home, "assets.yaml"),
          repoRoot: "",
          env: {},
        });
        assert.ok(families(usableModels(catalog, given, spec.offers, now)).has("openai"));
      });
    });
