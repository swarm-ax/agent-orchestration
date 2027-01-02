import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  assertParity,
  assertSelectionCachesEqual,
  BASE,
  CLAUDE_POOL,
  EMPTY,
  EXPIRED_FAST,
  FOLLOWUPS,
  MIXED_POOL,
  NOW,
  NOW_EPOCH,
  prepareFixture,
  QUARANTINE_LEDGER,
  READ_ADVISORY,
  RESET,
  resolveRunners,
  runCase,
  runInRoot,
  runners,
  type CaseSetup,
  type Runner,
  type RunOut,
} from "../../../tooling/process-fixtures/probe-p17-admission.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";

void test("configured-cap, clear-cap, and target-cap match Python byte-for-byte across cache modes", (t) => {
  assertParity(t, "configured-cap", {
    assets: CLAUDE_POOL,
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    args: [...BASE, "--capabilities"],
  });
  assertParity(t, "clear-cap", {
    assets: MIXED_POOL + EXPIRED_FAST + FOLLOWUPS,
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    args: [...BASE, "--capabilities"],
  });
  assertParity(t, "target-cap", {
    assets: MIXED_POOL,
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    args: [...BASE, "--provider", "claude", "--capabilities"],
  });
});

void test("fresh-cap and fresh-cap-429 match Python with cache=0 and preserve cold-cache deferral with cache=1", (t) => {
  const freshCfg: CaseSetup = {
    assets: CLAUDE_POOL,
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    claudeUsagePct: 51,
    usageCache: { fetched_at: NOW_EPOCH - 10, backoff_until: 0, used_percent: 12 },
    args: [...BASE, "--available", "claude:m,work:m", "--fresh", "--capabilities"],
  };
  assertParity(t, "fresh-cap", freshCfg, ["0"]);

  const backoffCfg: CaseSetup = {
    assets: CLAUDE_POOL,
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    usageCache: { fetched_at: NOW_EPOCH - 10, backoff_until: NOW_EPOCH + 180, used_percent: 12 },
    args: [...BASE, "--available", "claude:m,work:m", "--fresh", "--capabilities"],
  };
  assertParity(t, "fresh-cap-429", backoffCfg, ["0"]);

  // With AO_LEDGER_CACHE=1 and --fresh, cold cache must defer BEFORE any effect regardless of pendingWork
  // (including when ledger.jsonl is initially absent but sampling would create it).
  for (const [label, cfg] of [
    ["fresh-cap-cold", freshCfg],
    ["fresh-cap-absent-ledger", { ...freshCfg, ledger: undefined }],
    ["fresh-cap-429-cold", backoffCfg],
  ] as const) {
    for (const runner of runners()) {
      const got = runCase(t, runner, "1", cfg);
      assert.equal(got.exitCode, 1, `${label}/${runner}: ${got.stdout}${got.stderr}`);
      assert.ok(got.stderr.includes("capability cache refresh needs Python"), got.stderr);
      assert.deepEqual(got.calls, [], `${label}/${runner} must defer before sampling`);
      assert.equal(got.assets?.text, CLAUDE_POOL);
      assertSelectionCachesEqual(
        got.selectionCaches,
        { active: undefined, archives: undefined },
        `${label}/${runner}`,
      );
    }
  }
  // When ledger.jsonl is absent and 429 skips sampling (no ledger write), fresh-cap-429 answers natively.
  assertParity(t, "fresh-cap-429-no-ledger", { ...backoffCfg, ledger: undefined }, ["0", "1"], {
    compareSelectionCacheOnColdOne: true,
  });
});

void test("cache controls: warm selection caches match Python, missing cache fails control, and 0xff publishes no cache", (t) => {
  // Negative control 1: missing expected selection cache must fail assertSelectionCachesEqual.
  const pyCold = runCase(t, "python", "1", {
    assets: CLAUDE_POOL,
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    args: [...BASE, "--available", "claude:m,work:m", "--fresh", "--capabilities"],
  });
  assert.notEqual(pyCold.selectionCaches.active, undefined);
  assert.throws(() =>
    assertSelectionCachesEqual(
      { active: undefined, archives: undefined },
      pyCold.selectionCaches,
      "missing-cache-control",
    ),
  );

  // Negative control 2: AO_TEST_NATIVE_BIN pointing to a non-existent path fails loudly.
  assert.throws(
    () => resolveRunners("/nonexistent/ao-p17-native-binary"),
    pythonRegex("non-existent path"),
  );

  // Negative control 3: unreadable 0xff ledger saves assets, emits advisory once, and publishes 0 caches.
  for (const [label, args, caches] of [
    ["configured-cap-utf8", [...BASE, "--capabilities"], ["0", "1"] as const],
    [
      "fresh-cap-utf8",
      [...BASE, "--available", "claude:m,work:m", "--fresh", "--capabilities"],
      ["0"] as const,
    ],
  ] as const) {
    for (const cache of caches) {
      const cfg: CaseSetup = {
        assets: CLAUDE_POOL,
        ledger: Buffer.from([0xff]),
        claudeCreds: ".claude",
        args,
      };
      const py = runCase(t, "python", cache, cfg);
      assert.equal(py.exitCode, 0, py.stderr);
      assert.equal(py.stdout.split(READ_ADVISORY).length - 1, 1);
      assertSelectionCachesEqual(
        py.selectionCaches,
        { active: undefined, archives: undefined },
        "py-utf8",
      );
      for (const runner of runners()) {
        const got = runCase(t, runner, cache, cfg);
        assert.equal(got.exitCode, 0, `${label}/${runner}/${cache}: ${got.stderr}`);
        assert.equal(got.stdout, py.stdout);
        assert.deepEqual(got.assets, py.assets);
        assert.deepEqual(got.usageCaches, py.usageCaches);
        assertSelectionCachesEqual(
          got.selectionCaches,
          { active: undefined, archives: undefined },
          `${label}/${runner}/${cache}`,
        );
      }
    }
  }

  // Warm active + archive selection caches match Python on inert --fresh.
  const warmCfg: CaseSetup = {
    assets: EMPTY,
    ledger: QUARANTINE_LEDGER,
    files: { "ledger.jsonl.archive-0000000000000001": QUARANTINE_LEDGER },
    args: [...BASE, "--fresh", "--capabilities"],
  };
  const seedWarm = (runner: Runner): RunOut => {
    const root = mkdtempSync(join(tmpdir(), `ao-p17-warm-${runner}-`));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const fx = prepareFixture(root, warmCfg);
    const seed = runInRoot(
      root,
      "python",
      "1",
      { ...warmCfg, args: [...BASE, "--capabilities"] },
      fx,
    );
    assert.equal(seed.exitCode, 0, seed.stderr);
    assert.notEqual(seed.selectionCaches.active, undefined);
    assert.notEqual(seed.selectionCaches.archives, undefined);
    return runInRoot(root, runner, "1", warmCfg, fx);
  };
  const pyWarm = seedWarm("python");
  for (const runner of runners()) {
    const gotWarm = seedWarm(runner);
    assert.equal(gotWarm.exitCode, pyWarm.exitCode, gotWarm.stderr);
    assert.equal(gotWarm.stdout, pyWarm.stdout);
    assertSelectionCachesEqual(gotWarm.selectionCaches, pyWarm.selectionCaches, `warm/${runner}`);
  }
});

void test("init-cap seeds defaults and missing-cap probes without creating assets or history", (t) => {
  const rollout = JSON.stringify({
    timestamp: NOW,
    payload: {
      type: "token_count",
      rate_limits: { primary: { used_percent: 30, window_minutes: 300, resets_at: RESET } },
    },
  });
  assertParity(t, "init-cap-empty", {
    ledger: "",
    args: [...BASE, "--init", "--capabilities"],
  });
  assertParity(t, "init-cap-seeded", {
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    files: { ".codex/sessions/2026/12/25/rollout-1.jsonl": `${rollout}\n` },
    args: [...BASE, "--init", "--capabilities"],
  });
  assertParity(t, "missing-cap", {
    ledger: QUARANTINE_LEDGER,
    args: [...BASE, "--capabilities"],
  });
  const missingOut = runCase(t, "node", "0", {
    ledger: QUARANTINE_LEDGER,
    args: [...BASE, "--capabilities"],
  });
  assert.equal(missingOut.exitCode, 0);
  assert.equal(missingOut.assets, undefined);
  assert.ok(
    missingOut.stdout.includes(
      "[note] no assets file at assets.yaml: probing with defaults without saving (pass --init to create it)",
    ),
    missingOut.stdout,
  );
  assert.equal(missingOut.ledgerLines?.length, 12);
});

void test("cap-catalog-thresholds, cap-env-overrides, and cap-public-sampler match Python", (t) => {
  assertParity(t, "cap-catalog-thresholds-low", {
    assets: CLAUDE_POOL,
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    claudeUsagePct: 60,
    files: { "custom-catalog.yaml": "models: []\n" },
    args: [
      ...BASE,
      "--catalog",
      "custom-catalog.yaml",
      "--low-threshold",
      "50",
      "--exhausted-threshold",
      "90",
      "--capabilities",
    ],
  });
  assertParity(t, "cap-catalog-thresholds-exhausted", {
    assets: CLAUDE_POOL,
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    claudeUsagePct: 92,
    files: { "custom-catalog.yaml": "models: []\n" },
    args: [
      ...BASE,
      "--catalog",
      "custom-catalog.yaml",
      "--low-threshold",
      "50",
      "--exhausted-threshold",
      "90",
      "--capabilities",
    ],
  });
  const rollout = JSON.stringify({
    timestamp: NOW,
    payload: {
      type: "token_count",
      rate_limits: { primary: { used_percent: 25, window_minutes: 300, resets_at: RESET } },
    },
  });
  assertParity(t, "cap-env-overrides", {
    assets: CLAUDE_POOL + "  - id: codex\n",
    ledger: QUARANTINE_LEDGER,
    claudeCreds: "alt-claude",
    files: { "alt-codex/sessions/2026/12/25/rollout-1.jsonl": `${rollout}\n` },
    env: {
      CODEX_HOME: "<ROOT>/alt-codex",
      CLAUDE_CONFIG_DIR: "<ROOT>/alt-claude",
      TZ: "America/New_York",
      AGENT_ORCHESTRATION_HARNESS: "t3",
    },
    args: [
      "--assets",
      "assets.yaml",
      "--ledger",
      "ledger.jsonl",
      "--now",
      "2026-12-25T07:00:00",
      "--capabilities",
    ],
  });
  // Public CLI with no injected samplers uses the real Claude transport (not localSamplers stub defer).
  for (const cache of ["0", "1"] as const) {
    for (const runner of runners()) {
      const out = runCase(t, runner, cache, {
        assets: CLAUDE_POOL,
        ledger: QUARANTINE_LEDGER,
        claudeCreds: ".claude",
        args: [...BASE, "--capabilities"],
      });
      assert.equal(out.exitCode, 0, `${runner}/${cache}: ${out.stderr}`);
      assert.equal(out.calls.length, 1);
      assert.ok(out.stdout.includes("h/work effort quarantined"), out.stdout);
      assert.equal(out.assets?.text.includes("used_percent: 42"), true);
    }
  }
});

void test("cached usage hits preserve JSON window key order byte-for-byte with and without --capabilities", (t) => {
  const variants: readonly [string, string, string][] = [
    [
      "window-first",
      `{"window":"5h","resets_at":${JSON.stringify(RESET)},"used_percent":12}`,
      "      - window: 5h\n        resets_at:",
    ],
    [
      "alphabetical",
      `{"resets_at":${JSON.stringify(RESET)},"used_percent":12,"window":"5h"}`,
      "      - resets_at:",
    ],
    [
      "status-first",
      `{"status":"low","window":"5h","resets_at":${JSON.stringify(RESET)},"used_percent":12}`,
      "      - status: ok\n        window: 5h",
    ],
  ];
  for (const [name, winJson, expectedSnippet] of variants) {
    const raw = `{"result":{"used_percent":12,"window":"5h","resets_at":${JSON.stringify(RESET)},"windows":[${winJson}]},"fetched_at":${String(NOW_EPOCH - 10)},"backoff_until":0}`;
    for (const [mode, extra] of [
      ["cap", ["--capabilities"]],
      ["live", []],
    ] as const) {
      const cfg: CaseSetup = {
        assets: CLAUDE_POOL,
        ledger: QUARANTINE_LEDGER,
        claudeCreds: ".claude",
        usageCacheRaw: raw,
        args: [...BASE, ...extra],
      };
      assertParity(t, `reordered-cache-${name}-${mode}`, cfg, ["0", "1"]);
      const check = runCase(t, "node", "0", cfg);
      assert.deepEqual(check.calls, []);
      assert.equal(check.assets?.text.includes(expectedSnippet), true, check.assets?.text);
    }
  }
});

void test("cap-idempotency-key still defers with zero side effects (P18 guard preserved)", (t) => {
  for (const runner of runners()) {
    const out = runCase(t, runner, "0", {
      assets: CLAUDE_POOL,
      ledger: QUARANTINE_LEDGER,
      claudeCreds: ".claude",
      args: [...BASE, "--capabilities", "--idempotency-key", "test-key"],
    });
    assert.equal(out.exitCode, 1, `${runner}: ${out.stdout}${out.stderr}`);
    assert.ok(out.stderr.includes("probe --idempotency-key needs Python"), out.stderr);
    assert.deepEqual(out.calls, []);
    assert.equal(out.assets?.text, CLAUDE_POOL);
    assert.equal(out.ledgerLines?.length, 12);
    assert.deepEqual(out.usageCaches, {});
    assertSelectionCachesEqual(
      out.selectionCaches,
      { active: undefined, archives: undefined },
      `idempotency/${runner}`,
    );
  }
});
