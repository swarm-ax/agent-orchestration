// AC-16d3a inventory (orch_probe.py + orch_harness.py + orch_assets_check.py; #618):
// parseLiveProbeArgv: probe CLI flags (--init, --available, --low/exhausted-threshold, --fresh, --full).
// inferProbe / seedDefaultProviders / providerGroupValueErrors: pool inference, seeding, validation.
// formatProbeOutput: policy-change notices first, compact/short vs --full, CAP=10 truncation.
// runLiveProbeCommand: missing-assets unsaved mode, --init create, pluggable ProbeSamplers + ledger sink,
// Check #62 defer-before-mkdir/lock/write, Check #65 under-lock fail-closed, durability + single lock.
// Remaining for AC-16d3b: concrete probeCodex/probeClaude/probeAntigravity samplers + appendQuotaSamples.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import {
  formatProbeOutput,
  inferProbe,
  parseLiveProbeArgv,
  providerGroupValueErrors,
  runLiveProbeCommand,
  seedDefaultProviders,
  type ProbeSamplers,
} from "./entry-probe-live.ts";
import { nodeAssetsFileOps, type AssetsFileOps } from "./transaction.ts";

const NOW = "2026-12-25T12:00:00+00:00";

function sandbox(t: TestContext): string {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/dev/shm", "ao-probe-live-unit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const yamlMap = (text: string): YamlMap => parseYaml(text) as YamlMap;

function makeEnv(home: string, extra?: Record<string, string>): Record<string, string> {
  return {
    PATH: "/usr/bin:/bin",
    HOME: home,
    TMPDIR: home,
    ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
    ...extra,
  };
}

void test("parseLiveProbeArgv parses supported flags and defers unsupported ones", () => {
  const parsed = parseLiveProbeArgv([
    "--init",
    "--fresh",
    "--full",
    "--assets",
    "/tmp/a.yaml",
    "--now=2026-12-25T12:00:00Z",
    "--provider",
    "codex",
    "--available=codex:gpt-5,claude:sonnet",
    "--low-threshold",
    "70",
    "--exhausted-threshold=95.5",
    "--ledger",
    "/tmp/l.jsonl",
  ]);
  assert.equal(parsed.init, true);
  assert.equal(parsed.fresh, true);
  assert.equal(parsed.full, true);
  assert.equal(parsed.assets, "/tmp/a.yaml");
  assert.equal(parsed.now, "2026-12-25T12:00:00Z");
  assert.equal(parsed.provider, "codex");
  assert.equal(parsed.available, "codex:gpt-5,claude:sonnet");
  assert.equal(parsed.lowThreshold, 70);
  assert.equal(parsed.exhaustedThreshold, 95.5);
  assert.equal(parsed.ledger, "/tmp/l.jsonl");

  for (const bad of [
    ["--capabilities"],
    ["--idempotency-key", "k"],
    ["--init", "--init"],
    ["--assets", ""],
    ["--low-threshold", "nan"],
    ["--low-threshold", "abc"],
    ["--unknown"],
    ["positional"],
    ["--"],
  ]) {
    assert.throws(() => parseLiveProbeArgv(bad), `expected defer for ${JSON.stringify(bad)}`);
  }
});

void test("inferProbe matches orch_harness.infer_probe rules", () => {
  assert.deepEqual(inferProbe(yamlMap("id: codex\n")), { kind: "codex" });
  assert.deepEqual(inferProbe(yamlMap("id: Claude\n")), { kind: "claude" });
  assert.deepEqual(inferProbe(yamlMap("id: antigravity\n")), { kind: "antigravity" });
  assert.equal(inferProbe(yamlMap("id: manual\n")), undefined);
  assert.equal(inferProbe(yamlMap("id: codex\npolicy: avoid\n")), undefined);
  assert.equal(inferProbe(yamlMap("id: codex\npay_per_use: true\n")), undefined);
  assert.equal(inferProbe(yamlMap("id: codex\npolicy: true\n")), undefined);
  assert.deepEqual(inferProbe(yamlMap("id: work\nprobe:\n  kind: claude\n  config_dir: ~/.c\n")), {
    kind: "claude",
    config_dir: "~/.c",
  });
  assert.equal(inferProbe(yamlMap("id: work\npolicy: avoid\nprobe:\n  kind: claude\n")), undefined);
});

void test("seedDefaultProviders detects codex dir, claude credentials, and agy", () => {
  const home = "/fake/home";
  const seeded = seedDefaultProviders(
    { HOME: home, CODEX_HOME: "~/alt-codex", CLAUDE_CONFIG_DIR: "~/alt-claude" },
    home,
    {
      dirExists: (p) => p === "/fake/home/alt-codex",
      fileExists: (p) => p === "/fake/home/alt-claude/.credentials.json",
      hasAgy: () => true,
    },
  );
  assert.deepEqual(
    seeded.map((p) => [p.get("id"), (p.get("probe") as YamlMap).get("kind")]),
    [
      ["codex", "codex"],
      ["claude", "claude"],
      ["antigravity", "antigravity"],
    ],
  );
  assert.equal((seeded[1]?.get("probe") as YamlMap).get("config_dir"), "~/alt-claude");
});

void test("providerGroupValueErrors reports invalid group name, used_percent, and models", () => {
  const doc = yamlMap(
    [
      "providers:",
      "  - id: ag",
      "    groups:",
      "      - name: 42",
      "      - name: badpct",
      "        used_percent: nope",
      "      - name: badmodels",
      "        models: [ok, 7]",
      "      - name: good",
      "        used_percent: 50",
      "        models: [m1]",
      "",
    ].join("\n"),
  );
  const providers = doc.get("providers") as YamlMap[];
  assert.deepEqual(providerGroupValueErrors(providers), [
    "assets ag group 42: name must be a string",
    "assets ag group badpct: used_percent must be a finite number",
    "assets ag group badmodels: models must contain only strings",
  ]);
});

void test("formatProbeOutput puts policy notices first and caps compact lines at 10", () => {
  const emits = [
    ...Array.from({ length: 12 }, (_, i) => ({
      text: `line-${i}`,
      compact: true,
      short: `short-${i}`,
    })),
    { text: "hidden-detail", compact: false },
    { text: "warning: policy changed", compact: true, policyChange: true },
  ];
  const compact = formatProbeOutput(emits, false);
  assert.equal(compact[0], "warning: policy changed");
  assert.equal(compact[1], "short-0");
  assert.equal(compact[10], "short-9");
  assert.equal(compact[11], "… 2 more (rerun with --full)");
  assert.equal(compact.length, 12);

  const full = formatProbeOutput(emits, true);
  assert.equal(full[0], "warning: policy changed");
  assert.equal(full[1], "line-0");
  assert.equal(full[13], "hidden-detail");
  assert.equal(full.length, 14);
});

void test("Check #62: defer paths perform zero mkdirp, lockfile, or write operations", (t) => {
  const home = sandbox(t);
  const nested = join(home, "never-created", "assets.yaml");
  const touched: string[] = [];
  const baseOps = nodeAssetsFileOps();
  const spyOps: AssetsFileOps = {
    ...baseOps,
    mkdirp: (dir) => {
      touched.push(`mkdirp:${dir}`);
      baseOps.mkdirp(dir);
    },
    writeStaged: (dir, bytes, dur) => {
      touched.push(`write:${dir}`);
      return baseOps.writeStaged(dir, bytes, dur);
    },
    rename: (src, dst) => {
      touched.push(`rename:${dst}`);
      baseOps.rename(src, dst);
    },
  };

  // 1. --init with deferring flag (--capabilities)
  const r1 = runLiveProbeCommand(["--init", "--capabilities", "--assets", nested, "--now", NOW], {
    env: makeEnv(home),
    home,
    ops: spyOps,
    hasAgy: () => false,
  });
  assert.equal(r1.status, "defer");
  assert.deepEqual(touched, []);

  // 2. --init when seeded codex has no registered sampler
  mkdirSync(join(home, ".codex"));
  const r2 = runLiveProbeCommand(["--init", "--assets", nested, "--now", NOW], {
    env: makeEnv(home),
    home,
    ops: spyOps,
    hasAgy: () => false,
  });
  assert.equal(r2.status, "defer");
  assert.deepEqual(touched, []);

  // 3. --init with registered sampler returning a sample but no quota-sample sink (saved mode)
  const samplers: ProbeSamplers = {
    codex: () => ({
      ok: true,
      result: { used_percent: 20, window: "5h", resets_at: "2026-12-25T17:00:00+00:00" },
    }),
  };
  const r3 = runLiveProbeCommand(["--init", "--assets", nested, "--now", NOW], {
    env: makeEnv(home),
    home,
    ops: spyOps,
    samplers,
    hasAgy: () => false,
  });
  assert.equal(r3.status, "defer");
  assert.deepEqual(touched, []);

  // 4. Unsaved missing-assets mode with registered sampler writes NOTHING and succeeds
  const r4 = runLiveProbeCommand(["--assets", nested, "--now", NOW], {
    env: makeEnv(home),
    home,
    ops: spyOps,
    samplers,
    hasAgy: () => false,
  });
  assert.equal(r4.status, "handled");
  assert.equal(r4.exitCode, 0);
  assert.deepEqual(touched, []);
  assert.match(r4.stdout, /\[note\] no assets file at /u);
  assert.match(r4.stdout, /results not saved \(no assets file\): offer probe --init/u);
});

void test("Check #65: under-lock state change that defers fails closed without writing", (t) => {
  const home = sandbox(t);
  const file = join(home, "assets.yaml");
  const initial = [
    "version: 1",
    "updated: 2026-12-24T00:00:00+00:00",
    "providers:",
    "  - id: codex",
    "    status: ok",
    "",
  ].join("\n");
  writeFileSync(file, initial, { mode: 0o600 });

  const baseOps = nodeAssetsFileOps();
  let reads = 0;
  const racingOps: AssetsFileOps = {
    ...baseOps,
    readFile: (path) => {
      reads++;
      if (reads === 2 && path === file) {
        // Concurrent writer introduces a harnesses overlay before the locked read.
        writeFileSync(file, `${initial}harnesses:\n  t3:\n    providers: [codex]\n`, {
          mode: 0o600,
        });
      }
      return baseOps.readFile(path);
    },
  };

  const res = runLiveProbeCommand(["--assets", file, "--now", NOW], {
    env: makeEnv(home),
    home,
    ops: racingOps,
    samplers: {
      codex: () => ({
        ok: true,
        result: { used_percent: 30, window: "5h", resets_at: "2026-12-25T17:00:00+00:00" },
      }),
    },
    onQuotaSamples: () => {},
    hasAgy: () => false,
  });
  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 1);
  assert.match(res.stdout, /^action: assets changed during write; rerun /u);
  assert.match(readFileSync(file, "utf8"), /harnesses:/u);
});

void test("durability preference and quota-sample sink/advisory are honored", (t) => {
  const home = sandbox(t);
  const file = join(home, "assets.yaml");
  writeFileSync(
    file,
    [
      "version: 1",
      "updated: 2026-12-24T00:00:00+00:00",
      "preferences:",
      "  daemon:",
      "    durability: on",
      "  ledger:",
      "    quota_sample_min_minutes: 7",
      "providers:",
      "  - id: codex",
      "    status: ok",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );

  const baseOps = nodeAssetsFileOps();
  let sawDurability: boolean | undefined;
  let fsyncedDir = false;
  const spyOps: AssetsFileOps = {
    ...baseOps,
    writeStaged: (dir, bytes, dur) => {
      sawDurability = dur;
      return baseOps.writeStaged(dir, bytes, dur);
    },
    fsyncDir: (dir) => {
      fsyncedDir = true;
      baseOps.fsyncDir(dir);
    },
  };

  const recorded: { ledger: string; count: number; minMinutes: number }[] = [];
  const res = runLiveProbeCommand(["--assets", file, "--now", NOW], {
    env: makeEnv(home),
    home,
    ops: spyOps,
    samplers: {
      codex: () => ({
        ok: true,
        result: { used_percent: 25, window: "5h", resets_at: "2026-12-25T17:00:00+00:00" },
      }),
    },
    onQuotaSamples: (ledger, samples, _nowIso, minMinutes) => {
      recorded.push({ ledger, count: samples.length, minMinutes });
      throw new Error("read-only ledger");
    },
    hasAgy: () => false,
  });

  assert.equal(res.status, "handled");
  assert.equal(res.exitCode, 0);
  assert.equal(sawDurability, true);
  assert.equal(fsyncedDir, true);
  assert.deepEqual(recorded, [{ ledger: join(home, "ledger.jsonl"), count: 1, minMinutes: 7 }]);
  assert.match(res.stdout, /advisory: quota history could not be saved; restore ledger access/u);
});
