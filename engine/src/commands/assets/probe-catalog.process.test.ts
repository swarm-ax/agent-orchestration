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

  // Actually run Python on the same --available/--provider case-variant argv (F6: real parity).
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
  const dirTsAvail = sandbox(t, { "assets.yaml": assets });
  const tsFail = runLiveProbeCommand(availArgv(dirTsAvail), {
    env: envFor(dirTsAvail),
    home: dirTsAvail,
    cwd: dirTsAvail,
    hasAgy: () => false,
    samplers: {
      codex: () => ({
        ok: false,
        error: `unverified (no sessions dir at ${join(dirTsAvail, ".codex/sessions")})`,
      }),
    },
  });
  assertHandledMatchesPython(
    dirPy,
    dirTsAvail,
    availArgv,
    tsFail,
    "case-variant --available/--provider",
  );
  assert.equal(
    readFileSync(join(dirTsAvail, "assets.yaml"), "utf8"),
    readFileSync(join(dirPy, "assets.yaml"), "utf8"),
    "F6: updated assets.yaml must match Python byte-for-byte",
  );
  assert.ok(readFileSync(join(dirTsAvail, "assets.yaml"), "utf8").includes("id: codex"));
  assert.ok(!readFileSync(join(dirTsAvail, "assets.yaml"), "utf8").includes("id: CODEX"));
});

void test("F1: explicit --catalog and catalog.local.yaml drive approval expiry in both directions", (t) => {
  const assets = [
    "version: 1",
    "updated: 2026-12-24T00:00:00+00:00",
    "preferences:",
    "  approved_emergency:",
    "    - {target: gpt-6-3-astra, until: '2026-12-01T00:00:00Z'}",
    "    - {target: custom-model, until: '2026-12-01T00:00:00Z'}",
    "    - {target: local-model, until: '2026-12-01T00:00:00Z'}",
    "providers:",
    "  - id: manual",
    "    status: ok",
    "",
  ].join("\n");
  const catalog = [
    "models:",
    "  - id: custom-model",
    "    family: customfam",
    "    cost: emergency",
    "    rating: rated",
    "    scores: {high: 60}",
    "",
  ].join("\n");
  const localCatalog = [
    "models:",
    "  - id: local-model",
    "    family: localfam",
    "    cost: emergency",
    "    rating: rated",
    "    scores: {high: 60}",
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
    "--now",
    NOW,
  ];
  const ts = runLiveProbeCommand(argv(dirTs), {
    env: envFor(dirTs),
    home: dirTs,
    hasAgy: () => false,
  });
  assertHandledMatchesPython(dirPy, dirTs, argv, ts, "F1 approval expiry with explicit --catalog");
  const tsAssets = readFileSync(join(dirTs, "assets.yaml"), "utf8");
  const pyAssets = readFileSync(join(dirPy, "assets.yaml"), "utf8");
  assert.equal(tsAssets, pyAssets, "F1: updated assets.yaml must match Python");
  assert.ok(tsAssets.includes("gpt-6-3-astra"), "F1: bundled-only approval must be kept");
  assert.ok(!tsAssets.includes("custom-model"), "F1: explicit-catalog approval must be deleted");
  assert.ok(!tsAssets.includes("local-model"), "F1: local-catalog approval must be deleted");

  // Missing --catalog treats catalog as empty so bundled gpt-6-3-astra is still kept.
  const missAssets = [
    "version: 1",
    "updated: 2026-12-24T00:00:00+00:00",
    "preferences:",
    "  approved_emergency:",
    "    - {target: gpt-6-3-astra, until: '2026-12-01T00:00:00Z'}",
    "providers:",
    "  - id: manual",
    "    status: ok",
    "",
  ].join("\n");
  const missPy = sandbox(t, { "assets.yaml": missAssets });
  const missTs = sandbox(t, { "assets.yaml": missAssets });
  const missArgv = (d: string) => [
    "--assets",
    join(d, "assets.yaml"),
    "--catalog",
    join(d, "no-such.yaml"),
    "--now",
    NOW,
  ];
  const missOut = runLiveProbeCommand(missArgv(missTs), {
    env: envFor(missTs),
    home: missTs,
    hasAgy: () => false,
  });
  assertHandledMatchesPython(missPy, missTs, missArgv, missOut, "F1 missing --catalog expiry");
  assert.ok(readFileSync(join(missTs, "assets.yaml"), "utf8").includes("gpt-6-3-astra"));
});

void test("F2: explicit --catalog with quirks defers fast-tier check cleanly when config exists", (t) => {
  const files = {
    "assets.yaml": "version: 1\nproviders:\n  - id: manual\n    status: ok\n",
    "custom-catalog.yaml": [
      "quirks:",
      "  codex:",
      "    standard_service_tiers: [custom-standard]",
      "models: []",
      "",
    ].join("\n"),
    ".codex/config.toml": 'service_tier = "default"\n',
  };
  const dirPy = sandbox(t, files);
  const dirTs = sandbox(t, files);
  const argv = (d: string) => [
    "--assets",
    join(d, "assets.yaml"),
    "--catalog",
    join(d, "custom-catalog.yaml"),
    "--now",
    NOW,
  ];
  const py = runPython(dirPy, argv(dirPy));
  assert.equal(py.exitCode, 0);
  assert.ok(py.stdout.includes("service_tier"), "expected Python fast-tier restore action");

  const before = readFileSync(join(dirTs, "assets.yaml"), "utf8");
  const ts = runLiveProbeCommand(argv(dirTs), {
    env: envFor(dirTs),
    home: dirTs,
    hasAgy: () => false,
  });
  assert.equal(ts.status, "defer", "F2: must defer when explicit --catalog has quirks");
  assert.equal(ts.reason, "fast-tier");
  assert.equal(readFileSync(join(dirTs, "assets.yaml"), "utf8"), before);
});

void test("F3: existing invalid --catalog defers cleanly instead of exiting 0", (t) => {
  const files = {
    "assets.yaml": "version: 1\nproviders:\n  - id: manual\n    status: ok\n",
    "bad.yaml": "models: [\n",
  };
  const dirPy = sandbox(t, files);
  const dirTs = sandbox(t, files);
  const argv = (d: string) => [
    "--assets",
    join(d, "assets.yaml"),
    "--catalog",
    join(d, "bad.yaml"),
    "--now",
    NOW,
  ];
  const py = runPython(dirPy, argv(dirPy));
  assert.equal(py.exitCode, 1, "expected Python rc=1 on invalid catalog");

  const before = readFileSync(join(dirTs, "assets.yaml"), "utf8");
  const ts = runLiveProbeCommand(argv(dirTs), {
    env: envFor(dirTs),
    home: dirTs,
    hasAgy: () => false,
  });
  assert.equal(ts.status, "defer", "F3: invalid --catalog must defer before returning 0");
  assert.equal(ts.reason, "catalog");
  assert.equal(readFileSync(join(dirTs, "assets.yaml"), "utf8"), before);
});

void test("F4: missing or flag-like --catalog value matches Python stderr and exit code 2", (t) => {
  for (const args of [
    ["--catalog"],
    ["--catalog", "--provider", "x"],
    ["--catalog", "--full"],
    ["--catalog", "-weird.yaml"],
    ["--catalog", "--"],
  ]) {
    const dirPy = sandbox(t);
    const dirTs = sandbox(t);
    const ts = runLiveProbeCommand(args, {
      env: envFor(dirTs),
      home: dirTs,
      cwd: dirTs,
      hasAgy: () => false,
    });
    assertHandledMatchesPython(dirPy, dirTs, () => args, ts, `F4 ${JSON.stringify(args)}`);
    assert.equal(ts.status, "handled");
    assert.equal(ts.exitCode, 2);
    assert.deepEqual(readdirSync(dirTs), []);
  }
});

void test("F5: relative --catalog with parent segment (..) works from custom cwd matching Python", (t) => {
  const files = {
    "sub/assets.yaml": [
      "version: 1",
      "updated: 2026-12-24T00:00:00+00:00",
      "providers:",
      "  - id: manual",
      "    status: ok",
      "followups:",
      "  - kind: review",
      "    ref: item-rel-1",
      "    needs: '!otherfam/T3'",
      "    recorded_at: 2026-12-24T00:00:00+00:00",
      "",
    ].join("\n"),
    "cat/custom.yaml": [
      "models:",
      "  - id: custom-model",
      "    family: customfam",
      "    cost: normal",
      "    rating: rated",
      "    scores: {medium: 55}",
      "",
    ].join("\n"),
  };
  const dirPy = sandbox(t, files);
  const dirTs = sandbox(t, files);
  const argv = () => [
    "--assets",
    "assets.yaml",
    "--catalog",
    "../cat/custom.yaml",
    "--available",
    "manual:custom-model",
    "--now",
    NOW,
  ];
  const py = spawnSync("python3", [ORCH, "probe", ...argv()], {
    env: envFor(dirPy),
    cwd: join(dirPy, "sub"),
    encoding: "utf8",
  });
  const ts = runLiveProbeCommand(argv(), {
    env: envFor(dirTs),
    home: dirTs,
    cwd: join(dirTs, "sub"),
    hasAgy: () => false,
  });
  assert.equal(ts.status, "handled", "F5: ../cat/custom.yaml must not defer");
  assert.equal(ts.exitCode, py.status);
  assert.equal(ts.stdout.replaceAll(dirTs, "<D>"), py.stdout.replaceAll(dirPy, "<D>"));
  assert.equal(ts.stderr.replaceAll(dirTs, "<D>"), py.stderr.replaceAll(dirPy, "<D>"));
  assert.ok(ts.stdout.includes("item-rel-1"));
});
