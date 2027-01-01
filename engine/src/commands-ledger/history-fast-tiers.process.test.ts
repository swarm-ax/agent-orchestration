import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createFastTierState, recordTierFriction } from "../commands/ledger/history-fast-tiers.ts";
import { runLedgerCommand } from "./entry.ts";

const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
const threadKey = (id: string): string => createHash("sha256").update(id).digest("hex");
const line = (obj: Record<string, unknown>): string => JSON.stringify(obj) + "\n";
const fric = (id: string): string =>
  line({ event: "friction", failure_class: "unapproved-fast-tier", thread_key: threadKey(id) });
const selectRow = (ref: string): string =>
  line({
    event: "select",
    ref,
    provider: "codex",
    model: "m",
    effort: "low",
    role: "implementer",
  });
const usageRow = (fields: Record<string, unknown>): string =>
  line({ event: "usage", role: "implementer", ref: "PR-1", ...fields });

function withBox(
  files: Record<string, string>,
  policyUsage: boolean | undefined,
  run: (cwd: string, assetsPath: string, env: Record<string, string>) => void,
): void {
  const cwd = mkdtempSync(join(tmpdir(), "history-fast-tiers-"));
  const assetsPath = join(cwd, "assets.yaml");
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: cwd,
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    _AO_HANDED_OFF: "1",
  };
  try {
    for (const [name, data] of Object.entries(files)) writeFileSync(join(cwd, name), data);
    if (policyUsage !== undefined) {
      execFileSync("git", ["init", "-q"], { cwd, env });
      mkdirSync(join(cwd, ".agents"), { recursive: true });
      writeFileSync(
        join(cwd, ".agents/orchestration.md"),
        `- Usage: ${JSON.stringify({ flag_unapproved_fast: policyUsage })}\n`,
      );
    }
    run(cwd, assetsPath, env);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function assertMatchesPython(
  args: string[],
  files: Record<string, string>,
  policyUsage?: boolean,
): void {
  withBox(files, policyUsage, (cwd, assetsPath, env) => {
    const before = readdirSync(cwd).sort();
    const actual = runLedgerCommand("history", args, { cwd, assetsPath, env });
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    // Engine must stay strictly read-only.
    assert.deepEqual(readdirSync(cwd).sort(), before);
    const python = spawnSync("python3", ["-I", orch.pathname, "history", ...args], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(python.error);
    assert.deepEqual(
      [actual.exitCode, actual.stdout, actual.stderr],
      [python.status, python.stdout, python.stderr],
    );
  });
}

// R1: history --last slices weighed usage rows before checking fast tiers.
const r1Recorded =
  selectRow("PR-1") +
  usageRow({ ref: "PR-1", provider: "codex", service_tier: "ultrafast", tier_thread: "t-old" }) +
  fric("t-old") +
  selectRow("PR-2") +
  usageRow({ ref: "PR-2", provider: "codex", service_tier: "default", tier_thread: "t-new" });

const r1Unrecorded =
  selectRow("PR-1") +
  usageRow({ ref: "PR-1", provider: "codex", service_tier: "ultrafast", tier_thread: "t-old" }) +
  selectRow("PR-2") +
  usageRow({ ref: "PR-2", provider: "codex", service_tier: "default", tier_thread: "t-new" });

for (const [label, args, ledger] of [
  ["R1 --last 0 with prior fast run", ["--last", "0"], r1Recorded],
  ["R1 --last 1 with recorded fast run outside window", ["--last", "1"], r1Recorded],
  ["R1 --last 1 with unrecorded fast run outside window", ["--last", "1"], r1Unrecorded],
  ["R1 --last 2 with recorded fast run inside window", ["--last", "2"], r1Recorded],
] as const) {
  void test(`history ${label}`, () => {
    assertMatchesPython([...args], { "assets.yaml": "providers: []\n", "ledger.jsonl": ledger });
  });
}

// R2: flex is standard for codex/openai and fast for claude/anthropic in bundled catalog.
for (const [prov, tier, hasFric] of [
  ["codex", "flex", false],
  ["codex", "flex", true],
  ["openai", "flex", false],
  ["openai", "flex", true],
  ["claude", "flex", true],
  ["anthropic", "flex", true],
  ["codex", "fast", true],
  ["codex", "ultrafast", true],
  ["claude", "fast", true],
  ["anthropic", "ultrafast", true],
] as const) {
  void test(`history R2 provider=${prov} tier=${tier} fric=${hasFric}`, () => {
    const ledger =
      usageRow({ provider: prov, service_tier: tier, tier_thread: "t1" }) +
      (hasFric ? fric("t1") : "");
    assertMatchesPython([], { "assets.yaml": "providers: []\n", "ledger.jsonl": ledger });
    assertMatchesPython(["--usage"], { "assets.yaml": "providers: []\n", "ledger.jsonl": ledger });
  });
}

// R2: unrecorded fast flex on claude/anthropic must defer without writing.
for (const prov of ["claude", "anthropic"] as const) {
  void test(`history R2 defers unrecorded flex on ${prov}`, () => {
    const files = {
      "assets.yaml": "providers: []\n",
      "ledger.jsonl": usageRow({ provider: prov, service_tier: "flex", tier_thread: "t1" }),
    };
    withBox(files, undefined, (cwd, assetsPath, env) => {
      const before = readdirSync(cwd).sort();
      const actual = runLedgerCommand("history", [], { cwd, assetsPath, env });
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.deepEqual(readdirSync(cwd).sort(), before);
    });
  });
}

// R3: repo policy Usage.flag_unapproved_fast overrides assets.yaml in both directions.
const r3Ledger =
  usageRow({ provider: "codex", service_tier: "ultrafast", tier_thread: "t1" }) + fric("t1");
for (const [pol, pref] of [
  [undefined, undefined],
  [undefined, true],
  [undefined, false],
  [true, undefined],
  [true, true],
  [true, false],
  [false, undefined],
  [false, true],
  [false, false],
] as const) {
  void test(`history R3 policy=${pol} pref=${pref}`, () => {
    const assets =
      pref === undefined
        ? "providers: []\n"
        : `preferences:\n  usage:\n    flag_unapproved_fast: ${pref}\nproviders: []\n`;
    assertMatchesPython([], { "assets.yaml": assets, "ledger.jsonl": r3Ledger }, pol);
    assertMatchesPython(["--usage"], { "assets.yaml": assets, "ledger.jsonl": r3Ledger }, pol);
  });
}

// R4: provider ID with '/' defers to Python without writing (recorded or unrecorded).
for (const hasFric of [false, true]) {
  void test(`history R4 provider with slash fric=${hasFric}`, () => {
    const files = {
      "assets.yaml": "providers: []\n",
      "ledger.jsonl":
        usageRow({ provider: "my/pool", service_tier: "ultrafast", tier_thread: "t1" }) +
        (hasFric ? fric("t1") : ""),
    };
    withBox(files, undefined, (cwd, assetsPath, env) => {
      const before = readdirSync(cwd).sort();
      for (const args of [[], ["--usage"]]) {
        const actual = runLedgerCommand("history", args, { cwd, assetsPath, env });
        assert.equal(actual.status, "defer", JSON.stringify(actual));
      }
      assert.deepEqual(readdirSync(cwd).sort(), before);
    });
  });
}

// F1: multiple fast runs across threads accumulate exact counts per thread key.
void test("history --usage F1 counts multiple fast runs across threads", () => {
  const ledger =
    fric("t1") +
    fric("t2") +
    usageRow({ model: "alpha", provider: "codex", service_tier: "fast", tier_thread: "t1" }) +
    usageRow({ model: "alpha", source: "codex", service_tier: "fast", tier_thread: "t1" }) +
    usageRow({ model: "alpha", provider: "codex", service_tier: "ultrafast", tier_thread: "t2" });
  assertMatchesPython(["--usage", "--by", "model"], {
    "assets.yaml": "providers: []\n",
    "ledger.jsonl": ledger,
  });
  assertMatchesPython([], { "assets.yaml": "providers: []\n", "ledger.jsonl": ledger });
});

// Round 1 R1: flex with pool probe.kind: codex or source: t3 + provider_driver: codex must defer.
for (const [label, assets, row] of [
  [
    "pool-1 with probe.kind codex",
    "providers:\n  - id: pool-1\n    probe: {kind: codex}\n",
    { provider: "pool-1", service_tier: "flex", tier_thread: "t1" },
  ],
  [
    "source t3 with provider_driver codex",
    "providers: []\n",
    {
      provider: "other",
      source: "t3",
      provider_driver: "codex",
      service_tier: "flex",
      tier_thread: "t1",
    },
  ],
] as const) {
  void test(`history R1-review defers flex with ${label}`, () => {
    const files = { "assets.yaml": assets, "ledger.jsonl": usageRow(row) + fric("t1") };
    withBox(files, undefined, (cwd, assetsPath, env) => {
      const before = readdirSync(cwd).sort();
      for (const args of [[], ["--usage"]]) {
        const actual = runLedgerCommand("history", args, { cwd, assetsPath, env });
        assert.equal(actual.status, "defer", JSON.stringify(actual));
      }
      assert.deepEqual(readdirSync(cwd).sort(), before);
    });
  });
}

// Round 1 R2: catalog.local.yaml overrides for standard_service_tiers must defer.
for (const [label, localCatalog, tier] of [
  [
    "removes flex from codex",
    "quirks:\n  codex: {standard_service_tiers: [default, standard, auto]}\n",
    "flex",
  ],
  [
    "adds priority to codex",
    "quirks:\n  codex: {standard_service_tiers: [default, standard, auto, flex, priority]}\n",
    "priority",
  ],
] as const) {
  void test(`history R2-review defers when catalog.local.yaml ${label}`, () => {
    const files = {
      "assets.yaml": "providers: []\n",
      "catalog.local.yaml": localCatalog,
      "ledger.jsonl":
        usageRow({ provider: "codex", service_tier: tier, tier_thread: "t1" }) + fric("t1"),
    };
    withBox(files, undefined, (cwd, assetsPath, env) => {
      const before = readdirSync(cwd).sort();
      for (const args of [[], ["--usage"]]) {
        const actual = runLedgerCommand("history", args, { cwd, assetsPath, env });
        assert.equal(actual.status, "defer", JSON.stringify(actual));
      }
      assert.deepEqual(readdirSync(cwd).sort(), before);
    });
  });
}

// Round 1 R3: unusable ledger.jsonl.write.lock.sqlite must defer to preserve Python's warning.
void test("history R3-review defers when write lock is unusable", () => {
  const files = {
    "assets.yaml": "providers: []\n",
    "ledger.jsonl":
      usageRow({ provider: "codex", service_tier: "ultrafast", tier_thread: "t1" }) + fric("t1"),
  };
  withBox(files, undefined, (cwd, assetsPath, env) => {
    mkdirSync(join(cwd, "ledger.jsonl.write.lock.sqlite"));
    for (const args of [[], ["--usage"]]) {
      const actual = runLedgerCommand("history", args, { cwd, assetsPath, env });
      assert.equal(actual.status, "defer", JSON.stringify(actual));
    }
  });
});

// Round 1 R4: discarded --last row with out-of-range usd must not force deferral.
for (const args of [
  ["--usage", "--last", "1"],
  ["--usage", "--last", "1", "--by", "model", "--hide-amounts"],
]) {
  void test(`history R4-review ignores out-of-range usd outside ${args.join(" ")}`, () => {
    const ledger =
      usageRow({ model: "alpha", usage: { usd: { value: 1e30, provenance: "observed" } } }) +
      usageRow({ model: "beta", usage: { usd: { value: 1, provenance: "observed" } } });
    assertMatchesPython(args, { "assets.yaml": "providers: []\n", "ledger.jsonl": ledger });
  });
}

// Round 1 R5: invalid thread_key friction rows must not be retained.
void test("history R5-review drops invalid non-hex thread_key friction rows", () => {
  const state = createFastTierState();
  recordTierFriction(
    { event: "friction", failure_class: "unapproved-fast-tier", thread_key: "x".repeat(200) },
    state,
  );
  recordTierFriction(
    { event: "friction", failure_class: "unapproved-fast-tier", thread_key: threadKey("t1") },
    state,
  );
  assert.equal(state.seenThreads.size, 1);
  assert.ok(state.seenThreads.has(threadKey("t1")));
});
