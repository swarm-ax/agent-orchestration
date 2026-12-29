import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { historyAssets } from "../commands/ledger/history-assets.ts";
import { runLedgerCommand } from "./entry.ts";

const ORCH = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
const NOW = "2026-12-01T14:00:00+00:00";
const ENV = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  AO_LEDGER_CACHE: "0",
  AO_LEDGER_LOCKS: "0",
};

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-o17-history-2-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function row(data: Record<string, unknown>): string {
  return JSON.stringify(data) + "\n";
}

function usageRow(overrides: Record<string, unknown> = {}): string {
  return row({
    ts: "2026-12-01T10:00:00+00:00",
    observed_at: "2026-12-01T10:00:00+00:00",
    event: "usage",
    role: "orchestrator",
    repo: "orchard",
    ref: "item-1",
    thread_key: "t-1",
    usage: {
      context_window: { value: 100_000, provenance: "observed" },
      context_input_tokens: { value: 25_000, provenance: "observed" },
    },
    ...overrides,
  });
}

function expectParity(
  dir: string,
  args: string[],
  assetsText: string,
  ledgerText: string,
  catalogText?: string,
): { code: number; stdout: string; stderr: string } {
  const assetsPath = join(dir, "assets.yaml");
  writeFileSync(assetsPath, assetsText, "utf8");
  writeFileSync(join(dir, "ledger.jsonl"), ledgerText, "utf8");
  if (catalogText !== undefined)
    writeFileSync(join(dir, "catalog.local.yaml"), catalogText, "utf8");
  const engine = runLedgerCommand("history", args, { cwd: dir, assetsPath, env: ENV });
  assert.equal(engine.status, "handled", `expected handled, got ${JSON.stringify(engine)}`);
  const py = spawnSync("python3", [ORCH.pathname, "history", "--assets", assetsPath, ...args], {
    cwd: dir,
    env: { ...ENV, PYTHONUTF8: "1" },
    encoding: "utf8",
  });
  assert.equal(
    engine.exitCode,
    py.status,
    `exit code mismatch\npy stderr: ${py.stderr}\nengine stderr: ${engine.stderr}`,
  );
  assert.equal(engine.stdout, py.stdout, `stdout mismatch`);
  assert.equal(engine.stderr, py.stderr, `stderr mismatch`);
  return { code: engine.exitCode, stdout: engine.stdout, stderr: engine.stderr };
}

void test("history --context handles refresh matched pairs with parity (normal and --hide-amounts)", () => {
  const ledger =
    usageRow({
      run_key: "run-before",
      usage: {
        context_window: { value: 100_000, provenance: "observed" },
        context_input_tokens: { value: 60_000, provenance: "observed" },
        input_tokens: { value: 10_000, provenance: "observed" },
        cached_input_tokens: { value: 4_000, provenance: "observed" },
        cache_write_input_tokens: { value: 500, provenance: "observed" },
        output_tokens: { value: 1_200, provenance: "observed" },
        usd: { value: 0.0000123456, provenance: "estimated" },
      },
    }) +
    usageRow({
      run_key: "run-after",
      refresh: true,
      refresh_from: "run-before",
      usage: {
        context_window: { value: 100_000, provenance: "observed" },
        context_input_tokens: { value: 20_000, provenance: "observed" },
        input_tokens: { value: 3_000, provenance: "observed" },
        cached_input_tokens: { value: 1_000, provenance: "observed" },
        cache_write_input_tokens: { value: 100, provenance: "observed" },
        output_tokens: { value: 400, provenance: "observed" },
        usd: { value: 0.0000025, provenance: "estimated" },
      },
    }) +
    usageRow({
      run_key: "run-unmatched",
      refresh: true,
      refresh_from: "does-not-exist",
    });
  const baseArgs = ["--role", "orchestrator", "--context", "--now", NOW];
  withDir((dir) => {
    const normal = expectParity(dir, baseArgs, "version: 1\n", ledger);
    assert.ok(normal.stdout.includes("refreshes: 2; matched pairs: 1"));
    assert.ok(normal.stdout.includes("mean cost per turn (before -> after; tokens unless USD):"));
    assert.ok(normal.stdout.includes("total input: 10000 -> 3000 (1/1 pair(s))"));
    assert.ok(normal.stdout.includes("uncached input: 6000 -> 2000 (1/1 pair(s))"));
    assert.ok(normal.stdout.includes("estimated USD: 1.23456e-05 -> 2.5e-06 (1/1 pair(s))"));
  });
  withDir((dir) => {
    const hidden = expectParity(dir, [...baseArgs, "--hide-amounts"], "version: 1\n", ledger);
    assert.ok(hidden.stdout.includes("total input (1/1 pair(s))"));
    assert.ok(!hidden.stdout.includes("10000 -> 3000"));
  });
});

void test("history --context handles refresh pairs with missing metrics as unknown", () => {
  const ledger =
    usageRow({ run_key: "r1" }) + usageRow({ run_key: "r2", refresh: true, refresh_from: "r1" });
  withDir((dir) => {
    const res = expectParity(
      dir,
      ["--role", "orchestrator", "--context", "--now", NOW],
      "version: 1\n",
      ledger,
    );
    assert.ok(res.stdout.includes("total input: unknown (0/1 pair(s))"));
    assert.ok(res.stdout.includes("estimated USD: unknown (0/1 pair(s))"));
  });
});

void test("history --context reads quality preferences and falls back on invalid values", () => {
  const ledger =
    row({
      ts: "2026-12-01T09:50:00+00:00",
      event: "complete",
      repo: "orchard",
      ref: "item-1",
      thread_key: "t-1",
      outcome: "ok",
    }) +
    usageRow({
      ts: "2026-12-01T10:00:00+00:00",
      observed_at: "2026-12-01T10:00:00+00:00",
    }) +
    row({
      ts: "2026-12-01T10:12:00+00:00",
      event: "complete",
      repo: "orchard",
      ref: "item-1",
      thread_key: "t-1",
      outcome: "rework",
    });
  const baseArgs = ["--role", "orchestrator", "--context", "--now", NOW];
  const validAssets = [
    "version: 1",
    "preferences:",
    "  history:",
    "    quality_min_turns: 2",
    "    quality_window_minutes: 15",
    "    quality_events: true",
    "  ledger:",
    "    context_unknown_window_ratio: 0.25",
    "",
  ].join("\n");
  withDir((dir) => {
    const res = expectParity(dir, baseArgs, validAssets, ledger);
    assert.ok(res.stdout.includes("quality events by context window share"));
    assert.ok(res.stdout.includes("minimum 2 turns in each of two buckets and 2 positives"));
    assert.ok(res.stdout.includes("rework observed 0/0 derived 1/1"));
  });
  // Window of 5 minutes excludes the event at +12m
  const shortWindow = [
    "version: 1",
    "preferences:",
    "  history:",
    "    quality_window_minutes: 5",
    "    quality_events: true",
    "",
  ].join("\n");
  withDir((dir) => {
    const res = expectParity(dir, baseArgs, shortWindow, ledger);
    assert.ok(res.stdout.includes("rework observed 0/0 derived 0/1"));
  });
  // --no-quality-events overrides preference
  withDir((dir) => {
    const res = expectParity(dir, [...baseArgs, "--no-quality-events"], validAssets, ledger);
    assert.ok(!res.stdout.includes("quality events by context window share"));
  });
  // Invalid preference values fall back to Python defaults
  const invalidAssets = [
    "version: 1",
    "preferences:",
    "  history:",
    "    quality_min_turns: 0",
    "    quality_window_minutes: -5",
    '    quality_events: "yes"',
    "  ledger:",
    "    context_unknown_window_ratio: 1.5",
    "",
  ].join("\n");
  withDir((dir) => {
    const res = expectParity(dir, baseArgs, invalidAssets, ledger);
    assert.ok(!res.stdout.includes("quality events by context window share"));
    assert.ok(res.stdout.includes("minimum 5 turns in each of two buckets and 5 positives"));
  });
});

void test("history --compare honors history.continuation_hours and invalid fallback", () => {
  const ledger =
    row({
      ts: "2026-12-01T07:00:00Z",
      event: "select",
      role: "implementer",
      provider: "pool-a",
      model: "model-a",
      effort: "high",
      repo: "orchard",
      ref: "item-1",
      complexity: "standard",
      risk: "low",
    }) +
    row({
      ts: "2026-12-01T12:00:00Z",
      event: "complete",
      role: "implementer",
      provider: "pool-a",
      model: "model-a",
      effort: "high",
      repo: "orchard",
      ref: "item-1",
      outcome: "ok",
    }) +
    row({
      ts: "2026-12-01T09:00:00Z",
      event: "select",
      role: "implementer",
      provider: "pool-a",
      model: "model-b",
      effort: "high",
      repo: "orchard",
      ref: "item-2",
      complexity: "standard",
      risk: "low",
    }) +
    row({
      ts: "2026-12-01T09:10:00Z",
      event: "complete",
      role: "implementer",
      provider: "pool-a",
      model: "model-b",
      effort: "high",
      repo: "orchard",
      ref: "item-2",
      outcome: "ok",
    });
  const args = ["--compare", "model-a,model-b", "--now", NOW];
  const shortHours = "version: 1\npreferences:\n  history:\n    continuation_hours: 1\n";
  const invalidHours = "version: 1\npreferences:\n  history:\n    continuation_hours: 0\n";
  let shortOut = "";
  let defaultOut = "";
  withDir((dir) => {
    shortOut = expectParity(dir, args, shortHours, ledger).stdout;
  });
  withDir((dir) => {
    defaultOut = expectParity(dir, args, invalidHours, ledger).stdout;
  });
  assert.notEqual(shortOut, defaultOut, "continuation_hours=1 must differ from fallback 24");
  const floatHours = "version: 1\npreferences:\n  history:\n    continuation_hours: 1.0\n";
  withDir((dir) => {
    const assetsPath = join(dir, "assets.yaml");
    writeFileSync(assetsPath, floatHours, "utf8");
    writeFileSync(join(dir, "ledger.jsonl"), ledger, "utf8");
    const engine = runLedgerCommand("history", args, { cwd: dir, assetsPath, env: ENV });
    assert.equal(engine.status, "defer");
  });
});

void test("history --context defers float integer prefs and bounds > 2**31-1", () => {
  const ledger = usageRow();
  const baseArgs = ["--role", "orchestrator", "--context", "--now", NOW];
  for (const [key, val] of [
    ["quality_min_turns", "2.0"],
    ["quality_window_minutes", "15.0"],
  ]) {
    withDir((dir) => {
      const assetsPath = join(dir, "assets.yaml");
      writeFileSync(assetsPath, `version: 1\npreferences:\n  history:\n    ${key}: ${val}\n`);
      writeFileSync(join(dir, "ledger.jsonl"), ledger, "utf8");
      const engine = runLedgerCommand("history", baseArgs, { cwd: dir, assetsPath, env: ENV });
      assert.equal(engine.status, "defer", `${key}: ${val} should defer`);
    });
  }
  const hugeAssets = [
    "version: 1",
    "preferences:",
    "  history:",
    "    quality_min_turns: 2147483648",
    "    quality_window_minutes: 2147483648",
    "",
  ].join("\n");
  withDir((dir) => {
    const res = expectParity(dir, baseArgs, hugeAssets, ledger);
    assert.ok(res.stdout.includes("minimum 5 turns in each of two buckets and 5 positives"));
  });
});

void test("history --context defers unsafe usd amounts", () => {
  const ledger = usageRow({
    usage: {
      context_window: { value: 100_000, provenance: "observed" },
      context_input_tokens: { value: 25_000, provenance: "observed" },
      usd: { value: 1e16, provenance: "estimated" },
    },
  });
  withDir((dir) => {
    const assetsPath = join(dir, "assets.yaml");
    writeFileSync(assetsPath, "version: 1\n", "utf8");
    writeFileSync(join(dir, "ledger.jsonl"), ledger, "utf8");
    const engine = runLedgerCommand(
      "history",
      ["--role", "orchestrator", "--context", "--now", NOW],
      { cwd: dir, assetsPath, env: ENV },
    );
    assert.equal(engine.status, "defer");
  });
});

void test("history --context pairs empty run_key and refresh_from", () => {
  const ledger =
    usageRow({
      run_key: "",
      usage: {
        context_window: { value: 100_000, provenance: "observed" },
        context_input_tokens: { value: 25_000, provenance: "observed" },
        input_tokens: { value: 100, provenance: "observed" },
      },
    }) +
    usageRow({
      refresh: true,
      refresh_from: "",
      usage: {
        context_window: { value: 100_000, provenance: "observed" },
        context_input_tokens: { value: 25_000, provenance: "observed" },
        input_tokens: { value: 50, provenance: "observed" },
      },
    });
  withDir((dir) => {
    const res = expectParity(
      dir,
      ["--role", "orchestrator", "--context", "--now", NOW],
      "version: 1\n",
      ledger,
    );
    assert.ok(res.stdout.includes("refreshes: 1; matched pairs: 1"));
    assert.ok(res.stdout.includes("total input: 100 -> 50 (1/1 pair(s))"));
  });
});

void test("historyAssets formats integer and boolean followup ref and kind without deferring", () => {
  withDir((dir) => {
    const assetsPath = join(dir, "assets.yaml");
    writeFileSync(
      assetsPath,
      [
        "version: 1",
        "followups:",
        "  - ref: 42",
        "    kind: 7",
        "  - ref: true",
        "    kind: false",
        "",
      ].join("\n"),
      "utf8",
    );
    const loaded = historyAssets(dir, assetsPath, ENV);
    assert.deepEqual(loaded.followups, [
      { ref: "42", kind: "7" },
      { ref: "True", kind: "False" },
    ]);
  });
  withDir((dir) => {
    const assetsPath = join(dir, "assets.yaml");
    writeFileSync(assetsPath, "version: 1\nfollowups:\n  - ref: 42.0\n", "utf8");
    assert.throws(() => historyAssets(dir, assetsPath, ENV));
  });
});
