import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runProbeCommand } from "./probe.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const ORCH = join(REPO, "skills/agent-orchestration/scripts/orch.py");
const FIXTURE = join(REPO, "tests/fixtures/agy-usage-sample.json");
const NOW = "2026-11-20T21:00:00Z";
const FUTURE = "2027-01-01T00:00:00Z";

function makeTemp(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "probe-fast-tier-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function runPython(args: string[], cwd: string, env: Record<string, string>) {
  const r = spawnSync("python3", ["-I", "-B", ORCH, "probe", ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
  assert.equal(r.error, undefined, String(r.error));
  return r;
}

function assertMatchesPython(
  t: test.TestContext,
  setup: (dir: string) => void,
  argsFor: (dir: string) => string[],
  assertExtra?: (stdout: string, assets: string) => void,
) {
  const pyDir = makeTemp(t);
  const tsDir = makeTemp(t);
  setup(pyDir);
  setup(tsDir);
  const pyEnv = { HOME: pyDir, PATH: "/usr/bin:/bin" };
  const tsEnv = { HOME: tsDir, PATH: "/usr/bin:/bin" };
  const py = runPython(argsFor(pyDir), pyDir, pyEnv);
  const ts = runProbeCommand(argsFor(tsDir), {
    cwd: tsDir,
    home: tsDir,
    env: tsEnv,
    hasAgy: () => false,
  });
  assert.equal(ts.status, "handled", `expected handled, got ${JSON.stringify(ts)}`);
  assert.equal(ts.exitCode, py.status);
  assert.equal(ts.stdout.replaceAll(tsDir, "<DIR>"), py.stdout.replaceAll(pyDir, "<DIR>"));
  assert.equal(ts.stderr, py.stderr);
  assert.equal(
    readFileSync(join(tsDir, "assets.yaml"), "utf8").replaceAll(tsDir, "<DIR>"),
    readFileSync(join(pyDir, "assets.yaml"), "utf8").replaceAll(pyDir, "<DIR>"),
  );
  assertExtra?.(ts.stdout, readFileSync(join(tsDir, "assets.yaml"), "utf8"));
}

void test("expired approved_fast default matches Python oracle before and after restore", (t) => {
  const pyDir = makeTemp(t);
  const tsDir = makeTemp(t);

  for (const dir of [pyDir, tsDir]) {
    writeFileSync(join(dir, "config.toml"), 'service_tier = "priority"\n', "utf8");
    writeFileSync(
      join(dir, "assets.yaml"),
      [
        "preferences:",
        "  ledger: {usage_enabled: true}",
        `  approved_fast: [{target: pool-a, until: ${NOW}}]`,
        "providers:",
        "  - id: pool-a",
        `    probe: {kind: codex, codex_home: ${dir}}`,
        "",
      ].join("\n"),
      { encoding: "utf8", mode: 0o600 },
    );
  }

  const pyArgs = ["--provider", "pool-a", "--assets", join(pyDir, "assets.yaml"), "--now", NOW];
  const tsArgs = ["--provider", "pool-a", "--assets", join(tsDir, "assets.yaml"), "--now", NOW];
  const pyEnv = { HOME: pyDir, PATH: "/usr/bin:/bin" };
  const tsEnv = { HOME: tsDir, PATH: "/usr/bin:/bin" };

  const py1 = runPython(pyArgs, pyDir, pyEnv);
  const ts1 = runProbeCommand(tsArgs, { cwd: tsDir, home: tsDir, env: tsEnv, hasAgy: () => false });
  assert.equal(ts1.status, "handled");
  assert.equal(ts1.exitCode, py1.status);
  assert.equal(ts1.stdout.replaceAll(tsDir, "<DIR>"), py1.stdout.replaceAll(pyDir, "<DIR>"));
  assert.equal(ts1.stderr, py1.stderr);
  assert.equal(
    readFileSync(join(tsDir, "assets.yaml"), "utf8").replaceAll(tsDir, "<DIR>"),
    readFileSync(join(pyDir, "assets.yaml"), "utf8").replaceAll(pyDir, "<DIR>"),
  );
  assert.equal(readFileSync(join(tsDir, "config.toml"), "utf8"), 'service_tier = "priority"\n');

  writeFileSync(join(pyDir, "config.toml"), 'service_tier = "default"\n', "utf8");
  writeFileSync(join(tsDir, "config.toml"), 'service_tier = "default"\n', "utf8");
  const py2 = runPython(pyArgs, pyDir, pyEnv);
  const ts2 = runProbeCommand(tsArgs, { cwd: tsDir, home: tsDir, env: tsEnv, hasAgy: () => false });
  assert.equal(ts2.status, "handled");
  assert.equal(ts2.exitCode, py2.status);
  assert.equal(ts2.stdout.replaceAll(tsDir, "<DIR>"), py2.stdout.replaceAll(pyDir, "<DIR>"));
  assert.equal(ts2.stderr, py2.stderr);
  assert.equal(
    readFileSync(join(tsDir, "assets.yaml"), "utf8").replaceAll(tsDir, "<DIR>"),
    readFileSync(join(pyDir, "assets.yaml"), "utf8").replaceAll(pyDir, "<DIR>"),
  );
  assert.ok(readFileSync(join(tsDir, "assets.yaml"), "utf8").includes("approved_fast: []"));
});

void test("case-variant probe with --catalog writes canonical provider id", (t) => {
  const dir = makeTemp(t);
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, unknown>;
  const catalog = join(dir, "catalog.yaml");
  writeFileSync(catalog, "version: 1\nmodels:\n  - {id: gemini-4-neon, aliases: []}\n", "utf8");

  for (const selector of [
    ["--provider", "Antigravity"],
    ["--available", "Antigravity:gemini-4-neon"],
  ]) {
    const assets = join(dir, "assets.yaml");
    writeFileSync(assets, "providers:\n  - id: antigravity\n    probe: {kind: antigravity}\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    const result = runProbeCommand(
      [...selector, "--catalog", catalog, "--assets", assets, "--now", NOW],
      {
        cwd: dir,
        home: dir,
        env: { HOME: dir, PATH: "/usr/bin:/bin" },
        hasAgy: () => false,
        samplers: {
          antigravity: () => ({ ok: true, result: { groups: [], ...fixture } }),
        },
      },
    );
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 0);
    const updated = readFileSync(assets, "utf8");
    assert.equal(updated.split("  - id:").length - 1, 1);
    assert.ok(updated.includes("  - id: antigravity"));
  }
});

void test("F1: blank or whitespace --catalog exits 1 before touching expired lockouts", (t) => {
  for (const blank of ["", "   "]) {
    assertMatchesPython(
      t,
      (dir) => {
        writeFileSync(
          join(dir, "assets.yaml"),
          "providers:\n  - id: manual\n    status: exhausted\n    exhausted_until: 2026-11-01T00:00:00Z\n",
          { encoding: "utf8", mode: 0o600 },
        );
      },
      (dir) => ["--catalog", blank, "--assets", join(dir, "assets.yaml"), "--now", NOW],
      (stdout, assets) => {
        assert.ok(stdout.includes("--catalog requires a non-empty path"));
        assert.ok(assets.includes("status: exhausted"));
      },
    );
  }
});

void test("F2: more than 10 restore actions save and truncate unless --full", (t) => {
  for (const extra of [[], ["--full"]]) {
    assertMatchesPython(
      t,
      (dir) => {
        const providers: string[] = [];
        for (let i = 1; i <= 12; i++) {
          const home = join(dir, `p${i}`);
          mkdirSync(home, { recursive: true });
          writeFileSync(join(home, "config.toml"), 'service_tier = "priority"\n', "utf8");
          providers.push(`  - id: pool-${i}\n    probe: {kind: codex, codex_home: ${home}}`);
        }
        writeFileSync(
          join(dir, "assets.yaml"),
          [
            "preferences:",
            `  approved_fast: [{target: other-pool, until: ${NOW}}]`,
            "providers:",
            ...providers,
            "",
          ].join("\n"),
          { encoding: "utf8", mode: 0o600 },
        );
      },
      (dir) => [
        ...extra,
        "--available",
        Array.from({ length: 12 }, (_, i) => `pool-${i + 1}:m`).join(","),
        "--assets",
        join(dir, "assets.yaml"),
        "--now",
        NOW,
      ],
      (stdout, assets) => {
        assert.ok(assets.includes("approved_fast: []"));
        if (extra.includes("--full")) assert.ok(stdout.includes("pool-12"));
        else assert.ok(stdout.includes("… 2 more (rerun with --full)"));
      },
    );
  }
});

void test("F3: fast-tier detection respects bundled and explicit catalog standard_service_tiers", (t) => {
  // Bundled catalog lists flex as standard for codex.
  assertMatchesPython(
    t,
    (dir) => {
      writeFileSync(join(dir, "config.toml"), 'service_tier = "flex"\n', "utf8");
      writeFileSync(
        join(dir, "assets.yaml"),
        `providers:\n  - id: pool-a\n    probe: {kind: codex, codex_home: ${dir}}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
    },
    (dir) => ["--provider", "pool-a", "--assets", join(dir, "assets.yaml"), "--now", NOW],
    (stdout) => assert.ok(!stdout.includes("restore")),
  );

  // Explicit catalog narrows standard tiers so auto requires restore.
  assertMatchesPython(
    t,
    (dir) => {
      writeFileSync(join(dir, "config.toml"), 'service_tier = "auto"\n', "utf8");
      writeFileSync(
        join(dir, "catalog.yaml"),
        "version: 1\nquirks:\n  codex: {standard_service_tiers: [default]}\nmodels: []\n",
        "utf8",
      );
      writeFileSync(
        join(dir, "assets.yaml"),
        `providers:\n  - id: pool-a\n    probe: {kind: codex, codex_home: ${dir}}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
    },
    (dir) => [
      "--provider",
      "pool-a",
      "--catalog",
      join(dir, "catalog.yaml"),
      "--assets",
      join(dir, "assets.yaml"),
      "--now",
      NOW,
    ],
    (stdout) => assert.ok(stdout.includes("service_tier to default")),
  );

  // Explicit catalog widens standard tiers so priority is treated as standard.
  assertMatchesPython(
    t,
    (dir) => {
      writeFileSync(join(dir, "config.toml"), 'service_tier = "priority"\n', "utf8");
      writeFileSync(
        join(dir, "catalog.yaml"),
        "version: 1\nquirks:\n  codex: {standard_service_tiers: [default, priority]}\nmodels: []\n",
        "utf8",
      );
      writeFileSync(
        join(dir, "assets.yaml"),
        `providers:\n  - id: pool-a\n    probe: {kind: codex, codex_home: ${dir}}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
    },
    (dir) => [
      "--provider",
      "pool-a",
      "--catalog",
      join(dir, "catalog.yaml"),
      "--assets",
      join(dir, "assets.yaml"),
      "--now",
      NOW,
    ],
    (stdout) => assert.ok(!stdout.includes("restore")),
  );
});

void test("F4: follow-up evaluation during probe uses explicit --catalog", (t) => {
  assertMatchesPython(
    t,
    (dir) => {
      writeFileSync(
        join(dir, "catalog.yaml"),
        [
          "version: 1",
          "models:",
          "  - id: custom-model",
          "    family: custom-family",
          "    tier: T3",
          "    roles: [reviewer]",
          "    capabilities: [custom-cap]",
          "    efforts: [medium]",
          "    cost: standard",
          "",
        ].join("\n"),
        "utf8",
      );
      writeFileSync(
        join(dir, "assets.yaml"),
        [
          "providers:",
          "  - id: manual",
          "    status: ok",
          "followups:",
          "  - kind: preferred-review",
          "    ref: FU-1",
          "    needs: custom-model",
          `    recorded_at: "${NOW}"`,
          "",
        ].join("\n"),
        { encoding: "utf8", mode: 0o600 },
      );
    },
    (dir) => [
      "--available",
      "manual:custom-model",
      "--catalog",
      join(dir, "catalog.yaml"),
      "--assets",
      join(dir, "assets.yaml"),
      "--now",
      NOW,
    ],
    (stdout) => assert.ok(stdout.includes("followup due: [preferred-review] via manual: FU-1")),
  );
});

void test("F5: invalid approval entry with extra typo field is ignored like Python", (t) => {
  assertMatchesPython(
    t,
    (dir) => {
      writeFileSync(join(dir, "config.toml"), 'service_tier = "priority"\n', "utf8");
      writeFileSync(
        join(dir, "assets.yaml"),
        [
          "preferences:",
          `  approved_fast: [{target: pool-a, until: ${NOW}, typo: 1}]`,
          "providers:",
          "  - id: pool-a",
          `    probe: {kind: codex, codex_home: ${dir}}`,
          "",
        ].join("\n"),
        { encoding: "utf8", mode: 0o600 },
      );
    },
    (dir) => ["--provider", "pool-a", "--assets", join(dir, "assets.yaml"), "--now", NOW],
    (stdout) => assert.ok(stdout.includes("unapproved fast tier for pool-a")),
  );
});

void test("F6: duplicate service_tier in TOML is discarded like Python", (t) => {
  assertMatchesPython(
    t,
    (dir) => {
      writeFileSync(
        join(dir, "config.toml"),
        'service_tier = "default"\nservice_tier = "priority"\n',
        "utf8",
      );
      writeFileSync(
        join(dir, "assets.yaml"),
        `providers:\n  - id: pool-a\n    probe: {kind: codex, codex_home: ${dir}}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
    },
    (dir) => ["--provider", "pool-a", "--assets", join(dir, "assets.yaml"), "--now", NOW],
    (stdout) => assert.ok(!stdout.includes("restore")),
  );
});

void test("F7: TOML profile name with literal tab escapes as \\t like Python", (t) => {
  assertMatchesPython(
    t,
    (dir) => {
      writeFileSync(
        join(dir, "config.toml"),
        "profile = 'a\tb'\n[profiles.'a\tb']\nservice_tier = 'priority'\n",
        "utf8",
      );
      writeFileSync(
        join(dir, "assets.yaml"),
        `providers:\n  - id: pool-a\n    probe: {kind: codex, codex_home: ${dir}}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
    },
    (dir) => ["--provider", "pool-a", "--assets", join(dir, "assets.yaml"), "--now", NOW],
    (stdout) => assert.ok(stdout.includes("profiles.a\\tb.service_tier")),
  );
});

void test("F8: active and conditional approvals match Python without deferring", (t) => {
  // Active dated approval emits a note instead of restore.
  assertMatchesPython(
    t,
    (dir) => {
      writeFileSync(join(dir, "config.toml"), 'service_tier = "priority"\n', "utf8");
      writeFileSync(
        join(dir, "assets.yaml"),
        [
          "preferences:",
          `  approved_fast: [{target: pool-a, until: ${FUTURE}}]`,
          "providers:",
          "  - id: pool-a",
          `    probe: {kind: codex, codex_home: ${dir}}`,
          "",
        ].join("\n"),
        { encoding: "utf8", mode: 0o600 },
      );
    },
    (dir) => ["--provider", "pool-a", "--assets", join(dir, "assets.yaml"), "--now", NOW],
    (stdout) => {
      assert.ok(stdout.includes("sets priority globally; approval pool-a expires"));
      assert.ok(!stdout.includes("restore"));
    },
  );

  // Permanent string approval omits expiry suffix.
  assertMatchesPython(
    t,
    (dir) => {
      writeFileSync(join(dir, "config.toml"), 'service_tier = "priority"\n', "utf8");
      writeFileSync(
        join(dir, "assets.yaml"),
        [
          "preferences:",
          "  approved_fast: [pool-a]",
          "providers:",
          "  - id: pool-a",
          `    probe: {kind: codex, codex_home: ${dir}}`,
          "",
        ].join("\n"),
        { encoding: "utf8", mode: 0o600 },
      );
    },
    (dir) => ["--provider", "pool-a", "--assets", join(dir, "assets.yaml"), "--now", NOW],
    (stdout) => assert.ok(stdout.includes("sets priority globally; apply fast per dispatch")),
  );

  // Expired conditional approval matches Python restore action.
  assertMatchesPython(
    t,
    (dir) => {
      writeFileSync(join(dir, "config.toml"), 'service_tier = "priority"\n', "utf8");
      writeFileSync(
        join(dir, "assets.yaml"),
        [
          "preferences:",
          `  approved_fast: [{target: pool-a, when: {role: [implementer]}, until: ${NOW}}]`,
          "providers:",
          "  - id: pool-a",
          `    probe: {kind: codex, codex_home: ${dir}}`,
          "",
        ].join("\n"),
        { encoding: "utf8", mode: 0o600 },
      );
    },
    (dir) => ["--provider", "pool-a", "--assets", join(dir, "assets.yaml"), "--now", NOW],
    (stdout) => assert.ok(stdout.includes("approval for pool-a expired at")),
  );

  // Active conditional approval still matches Python restore action.
  assertMatchesPython(
    t,
    (dir) => {
      writeFileSync(join(dir, "config.toml"), 'service_tier = "priority"\n', "utf8");
      writeFileSync(
        join(dir, "assets.yaml"),
        [
          "preferences:",
          `  approved_fast: [{target: pool-a, when: {role: [implementer]}, until: ${FUTURE}}]`,
          "providers:",
          "  - id: pool-a",
          `    probe: {kind: codex, codex_home: ${dir}}`,
          "",
        ].join("\n"),
        { encoding: "utf8", mode: 0o600 },
      );
    },
    (dir) => ["--provider", "pool-a", "--assets", join(dir, "assets.yaml"), "--now", NOW],
    (stdout) => assert.ok(stdout.includes("restore")),
  );
});
