// Differential tests for PR A of #3237: --catalog validation, follow-up threading,
// missing catalog handling, catalog.local.yaml merge, and case-variant provider lookup.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import type { CommandResult } from "../shared/result.ts";
import { runLiveProbeCommand } from "./probe-live.ts";
import { nodeAssetsFileOps, type AssetsFileOps } from "./transaction.ts";

const ORCH = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const NOW = "2026-12-25T12:00:00+00:00";

function sandbox(t: TestContext, files: Readonly<Record<string, string>> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "ao-probe-catalog-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body, { mode: 0o600 });
  }
  return dir;
}

const envFor = (home: string): Record<string, string> => ({
  HOME: home,
  PATH: "/usr/bin:/bin",
  TMPDIR: home,
  TZ: "UTC",
  LC_ALL: "C",
  AO_LEDGER_CACHE: "0",
});

function runPython(dir: string, argv: readonly string[]) {
  const out = spawnSync("python3", [ORCH, "probe", ...argv], {
    env: envFor(dir),
    cwd: dir,
    encoding: "utf8",
  });
  return { exitCode: out.status, stdout: out.stdout, stderr: out.stderr };
}

function assertHandledMatchesPython(
  dirPy: string,
  dirTs: string,
  argvFor: (dir: string) => readonly string[],
  tsResult: CommandResult,
  label: string,
): void {
  const py = runPython(dirPy, argvFor(dirPy));
  assert.equal(tsResult.status, "handled", `${label}: expected handled`);
  assert.equal(tsResult.exitCode, py.exitCode, `${label}: exitCode mismatch`);
  assert.equal(
    tsResult.stdout.replaceAll(dirTs, "<D>"),
    py.stdout.replaceAll(dirPy, "<D>"),
    `${label}: stdout mismatch`,
  );
  assert.equal(
    tsResult.stderr.replaceAll(dirTs, "<D>"),
    py.stderr.replaceAll(dirPy, "<D>"),
    `${label}: stderr mismatch`,
  );
}

void test("blank --catalog refuses with rc=1 matching Python before any read, lock, or write", (t) => {
  for (const extra of [
    ["--catalog", ""],
    ["--catalog", "   "],
    ["--catalog=   "],
    ["--catalog="],
  ]) {
    const dirPy = sandbox(t);
    const dirTs = sandbox(t);
    const touched: string[] = [];
    const baseOps = nodeAssetsFileOps();
    const spyOps: AssetsFileOps = {
      ...baseOps,
      readFile: (p) => {
        touched.push(`read:${p}`);
        return baseOps.readFile(p);
      },
      mkdirp: (p) => {
        touched.push(`mkdirp:${p}`);
        baseOps.mkdirp(p);
      },
      writeStaged: (d, b, dur) => {
        touched.push(`write:${d}`);
        return baseOps.writeStaged(d, b, dur);
      },
      rename: (s, dst) => {
        touched.push(`rename:${dst}`);
        baseOps.rename(s, dst);
      },
    };
    const argv = (d: string) => [
      "--init",
      "--assets",
      join(d, "never", "assets.yaml"),
      "--now",
      NOW,
      ...extra,
    ];
    const ts = runLiveProbeCommand(argv(dirTs), {
      env: envFor(dirTs),
      home: dirTs,
      cwd: dirTs,
      ops: spyOps,
      hasAgy: () => false,
    });
    assertHandledMatchesPython(dirPy, dirTs, argv, ts, JSON.stringify(extra));
    assert.deepEqual(touched, [], `expected zero I/O for ${JSON.stringify(extra)}`);
    assert.deepEqual(readdirSync(dirTs), []);
    assert.deepEqual(readdirSync(dirPy), []);
  }
});

void test("explicit --catalog threads into followupSummary and matches Python", (t) => {
  const assets = [
    "version: 1",
    "updated: 2026-12-24T00:00:00+00:00",
    "providers:",
    "  - id: manual",
    "    status: ok",
    "followups:",
    "  - kind: review",
    "    ref: item-cat-1",
    "    needs: '!otherfam/T3'",
    "    recorded_at: 2026-12-24T00:00:00+00:00",
    "",
  ].join("\n");
  const catalog = [
    "models:",
    "  - id: custom-model",
    "    family: customfam",
    "    cost: normal",
    "    rating: rated",
    "    scores: {medium: 55}",
    "",
  ].join("\n");
  const files = { "assets.yaml": assets, "custom-catalog.yaml": catalog };
  const dirPy = sandbox(t, files);
  const dirTs = sandbox(t, files);
  const argv = (d: string) => [
    "--assets",
    join(d, "assets.yaml"),
    "--catalog",
    join(d, "custom-catalog.yaml"),
    "--available",
    "manual:custom-model",
    "--now",
    NOW,
  ];
  const ts = runLiveProbeCommand(argv(dirTs), {
    env: envFor(dirTs),
    home: dirTs,
    cwd: dirTs,
    hasAgy: () => false,
  });
  assertHandledMatchesPython(dirPy, dirTs, argv, ts, "explicit --catalog follow-up");
  assert.ok(ts.status === "handled" && ts.stdout.includes("followup due:"));
  assert.ok(ts.stdout.includes("item-cat-1"));
});

void test("missing --catalog treats catalog as empty matching Python", (t) => {
  const assets = [
    "version: 1",
    "updated: 2026-12-24T00:00:00+00:00",
    "providers:",
    "  - id: manual",
    "    status: ok",
    "followups:",
    "  - kind: review",
    "    ref: item-miss-1",
    "    needs: '!otherfam/T3'",
    "    recorded_at: 2026-12-24T00:00:00+00:00",
    "",
  ].join("\n");
  const dirPy = sandbox(t, { "assets.yaml": assets });
  const dirTs = sandbox(t, { "assets.yaml": assets });
  const argv = (d: string) => [
    "--assets",
    join(d, "assets.yaml"),
    "--catalog",
    join(d, "no-such-catalog.yaml"),
    "--available",
    "manual:custom-model",
    "--now",
    NOW,
  ];
  const ts = runLiveProbeCommand(argv(dirTs), {
    env: envFor(dirTs),
    home: dirTs,
    cwd: dirTs,
    hasAgy: () => false,
  });
  assertHandledMatchesPython(dirPy, dirTs, argv, ts, "missing --catalog");
});

void test("explicit --catalog merges sibling catalog.local.yaml matching Python", (t) => {
  const assets = [
    "version: 1",
    "updated: 2026-12-24T00:00:00+00:00",
    "providers:",
    "  - id: manual",
    "    status: ok",
    "followups:",
    "  - kind: review",
    "    ref: item-local-1",
    "    needs: '!otherfam/T3'",
    "    recorded_at: 2026-12-24T00:00:00+00:00",
    "",
  ].join("\n");
  const catalog = "models: []\n";
  const localCatalog = [
    "models:",
    "  - id: local-only-model",
    "    family: localfam",
    "    cost: normal",
    "    rating: rated",
    "    scores: {medium: 55}",
    "",
  ].join("\n");
  const files = {
    "assets.yaml": assets,
    "custom-catalog.yaml": catalog,
    "catalog.local.yaml": localCatalog,
  };
  const dirPy = sandbox(t, files);
  const dirTs = sandbox(t, files);
  const argv = (d: string) => [
    "--assets",
    join(d, "assets.yaml"),
    "--catalog",
    join(d, "custom-catalog.yaml"),
    "--available",
    "manual:local-only-model",
    "--now",
    NOW,
  ];
  const ts = runLiveProbeCommand(argv(dirTs), {
    env: envFor(dirTs),
    home: dirTs,
    cwd: dirTs,
    hasAgy: () => false,
  });
  assertHandledMatchesPython(dirPy, dirTs, argv, ts, "catalog.local.yaml merge");
  assert.ok(ts.status === "handled" && ts.stdout.includes("followup due:"));
  assert.ok(ts.stdout.includes("item-local-1"));
});

void test("case-variant --provider resolves canonically matching Python", (t) => {
  const assets = [
    "version: 1",
    "updated: 2026-12-24T00:00:00+00:00",
    "providers:",
    "  - id: codex",
    "    status: ok",
    "",
  ].join("\n");
  const dirPy = sandbox(t, { "assets.yaml": assets });
  const dirTs = sandbox(t, { "assets.yaml": assets });
  const argv = (d: string) => [
    "--assets",
    join(d, "assets.yaml"),
    "--provider",
    "CODEX",
    "--ledger",
    join(d, "ledger.jsonl"),
    "--now",
    NOW,
  ];
  const ts = runLiveProbeCommand(argv(dirTs), {
    env: envFor(dirTs),
    home: dirTs,
    cwd: dirTs,
    hasAgy: () => false,
    samplers: {
      codex: () => ({
        ok: true,
        result: { used_percent: 15, window: "5h", resets_at: "2026-12-25T17:00:00+00:00" },
      }),
    },
  });
  assert.equal(ts.status, "handled");
  assert.equal(ts.exitCode, 0);
  assert.ok(ts.stdout.includes("probed 1 provider(s) (1 ok)"));
  const updated = readFileSync(join(dirTs, "assets.yaml"), "utf8");
  assert.ok(updated.includes("id: codex"));
  assert.ok(!updated.includes("id: CODEX"));

  // Also verify Python resolves --provider CODEX canonically with --available CODEX:m1 (no live codex needed).
  const availArgv = (d: string) => [
    "--assets",
    join(d, "assets.yaml"),
    "--available",
    "CODEX:m1",
    "--provider",
    "cOdEx",
    "--now",
    NOW,
  ];
  const tsFail = runLiveProbeCommand(availArgv(dirTs), {
    env: envFor(dirTs),
    home: dirTs,
    cwd: dirTs,
    hasAgy: () => false,
    samplers: {
      codex: () => ({ ok: false, error: "unverified (no codex)" }),
    },
  });
  assert.equal(tsFail.status, "handled");
  assert.ok(tsFail.stdout.includes("codex: unverified"));
  assert.equal(tsFail.stdout.includes("CODEX:"), false);
  assert.equal(readdirSync(dirPy).includes("assets.yaml"), true);
});
