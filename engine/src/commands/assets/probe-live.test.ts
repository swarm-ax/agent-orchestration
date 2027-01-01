// AC-16d3a inventory (orch_probe.py + orch_harness.py; #618):
// parseLiveProbeArgv: probe CLI flags (--init, --fresh, --full, --assets, --now, --provider, --ledger).
// inferProbe / seedDefaultProviders / formatProbeOutput: pool inference, seeding, CAP=10 output.
// runLiveProbeCommand: missing-assets unsaved mode, --init create, pluggable ProbeSamplers + ledger sink,
// Check #62 defer-before-mkdir/lock/write, Check #65 under-lock fail-closed, durability + single lock.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import {
  formatProbeOutput,
  inferProbe,
  parseLiveProbeArgv,
  runLiveProbeCommand,
  seedDefaultProviders,
  type ProbeSamplers,
} from "./entry-probe-live.ts";
import { probeCaller } from "./probe-paths.ts";
import { nodeAssetsFileOps, type AssetsFileOps } from "./transaction.ts";

const NOW = "2026-12-25T12:00:00+00:00";

function sandbox(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "ao-probe-live-unit-"));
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
    "--catalog",
    "/tmp/c.yaml",
    "--now=2026-12-25T12:00:00Z",
    "--provider",
    "codex",
    "--ledger",
    "/tmp/l.jsonl",
    "--low-threshold",
    "70",
    "--exhausted-threshold=95",
  ]);
  assert.equal(parsed.init, true);
  assert.equal(parsed.fresh, true);
  assert.equal(parsed.full, true);
  assert.equal(parsed.assets, "/tmp/a.yaml");
  assert.equal(parsed.catalog, "/tmp/c.yaml");
  assert.equal(parsed.now, "2026-12-25T12:00:00Z");
  assert.equal(parsed.provider, "codex");
  assert.equal(parsed.ledger, "/tmp/l.jsonl");

  assert.equal(parsed.lowThreshold, 70);
  assert.equal(parsed.exhaustedThreshold, 95);

  for (const bad of [
    ["--capabilities"],
    ["--available", "@pairs.txt"],
    ["--idempotency-key", "k"],
    ["--assets", ""],
    ["--ledger", ""],
    ["--ledger="],
    ["--ledger", " "],
    ["--unknown"],
    ["positional"],
    ["--"],
  ]) {
    assert.throws(() => parseLiveProbeArgv(bad), `expected defer for ${JSON.stringify(bad)}`);
  }
});

void test("parseLiveProbeArgv accepts repeated flags and uses the last value", () => {
  const parsed = parseLiveProbeArgv([
    "--full",
    "--full",
    "--fresh",
    "--fresh",
    "--init",
    "--init",
    "--assets",
    "a",
    "--assets",
    "b",
    "--now",
    "2026-12-24T12:00:00Z",
    "--now",
    NOW,
    "--provider",
    "one",
    "--provider",
    "two",
    "--available",
    "a:b",
    "--available",
    "c:d",
    "--ledger",
    "a",
    "--ledger",
    "b",
  ]);
  assert.deepEqual(parsed, {
    full: true,
    fresh: true,
    init: true,
    assets: "b",
    catalog: undefined,
    now: NOW,
    provider: "two",
    discovery: { kind: "inline", pairs: ["c:d"] },
    capabilities: false,
    ledger: "b",
    lowThreshold: undefined,
    exhaustedThreshold: undefined,
  });
});

void test("space-separated dash-prefixed values follow argparse token classification", (t) => {
  const home = sandbox(t);
  for (const value of ["-1a", "-1", "-.5", "-", "-with space"]) {
    assert.equal(parseLiveProbeArgv(["--provider", value]).provider, value);
  }
  const result = runLiveProbeCommand(
    ["--init", "--assets", join(home, "never-created", "assets.yaml"), "--provider", "-h"],
    { env: makeEnv(home), home, samplers: {}, hasAgy: () => false },
  );
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 2);
  assert.deepEqual(readdirSync(home), []);
  assert.equal(parseLiveProbeArgv(["--provider=-h"]).provider, "-h");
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
  assert.throws(() => inferProbe(yamlMap("id: work\nprobe:\n  kind: 5\n")));
  assert.throws(() => inferProbe(yamlMap("id: work\nprobe:\n  kind: true\n")));
});

void test("seedDefaultProviders detects codex dir, claude credentials, and agy", () => {
  const home = "/fake/home";
  const seeded = seedDefaultProviders(
    probeCaller(
      home,
      { HOME: home, CODEX_HOME: "~/alt-codex", CLAUDE_CONFIG_DIR: "~/alt-claude" },
      { kind: "unknown" },
    ),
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
  const claudeProbe = seeded[1]?.get("probe") as YamlMap | undefined;
  assert.equal(claudeProbe?.get("config_dir"), "~/alt-claude");
});

void test("invalid group fields report repairs before touching assets.yaml", (t) => {
  const home = sandbox(t);
  const file = join(home, "assets.yaml");
  const bad =
    "version: 1\nupdated: 2026-12-24T00:00:00+00:00\nproviders:\n  - id: ag\n    groups:\n      - name: g1\n        used_percent: nope\n";
  writeFileSync(file, bad, { mode: 0o600 });
  const r = runLiveProbeCommand(["--assets", file, "--now", NOW], {
    env: makeEnv(home),
    home,
    hasAgy: () => false,
  });
  assert.equal(r.status, "handled");
  assert.equal(readFileSync(file, "utf8"), bad);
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
    samplers: {},
    hasAgy: () => false,
  });
  assert.equal(r2.status, "defer");
  assert.deepEqual(touched, []);

  // 3. An unsupported quota archive must defer before creating assets.
  const ledger = join(home, "ledger.jsonl");
  writeFileSync(ledger + ".rollup", "unsupported archive\n");
  const samplers: ProbeSamplers = {
    codex: () => ({
      ok: true,
      result: { used_percent: 20, window: "5h", resets_at: "2026-12-25T17:00:00+00:00" },
    }),
  };
  const r3 = runLiveProbeCommand(["--init", "--now", NOW, "--ledger", ledger], {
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
  assert.ok(r4.stdout.includes("[note] no assets file at "));
  assert.ok(r4.stdout.includes("results not saved (no assets file): offer probe --init"));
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
    env: makeEnv(home, { AGENT_ORCHESTRATION_HARNESS: "t3" }),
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
  assert.ok(res.stdout.startsWith("action: assets changed during write; rerun "));
  assert.ok(readFileSync(file, "utf8").includes("harnesses:"));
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
  assert.ok(
    res.stdout.includes("advisory: quota history could not be saved; restore ledger access"),
  );
});

void test("F1 & F2 regressions: empty --ledger and prototype/non-string probe.kind", (t) => {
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
  };

  for (const args of [
    ["--init", "--assets", nested, "--now", NOW, "--ledger", ""],
    ["--init", "--assets", nested, "--now", NOW, "--ledger="],
    ["--init", "--assets", nested, "--now", NOW, "--ledger", " "],
  ]) {
    const r = runLiveProbeCommand(args, {
      env: makeEnv(home),
      home,
      ops: spyOps,
      hasAgy: () => false,
    });
    assert.equal(r.status, "handled", JSON.stringify(args));
    assert.equal(r.exitCode, 1);
    assert.ok(r.stdout.startsWith("error: --ledger requires a non-empty path"));
  }
  assert.deepEqual(touched, []);

  // F2: kind: toString and kind: constructor must not invoke Object.prototype methods.
  const protoFile = join(home, "proto-assets.yaml");
  writeFileSync(
    protoFile,
    [
      "version: 1",
      "updated: 2026-12-24T00:00:00+00:00",
      "providers:",
      "  - id: p1",
      "    probe:",
      "      kind: toString",
      "  - id: p2",
      "    probe:",
      "      kind: constructor",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  const protoRes = runLiveProbeCommand(["--assets", protoFile, "--now", NOW], {
    env: makeEnv(home),
    home,
    samplers: {},
    hasAgy: () => false,
  });
  assert.equal(protoRes.status, "handled");
  assert.equal(protoRes.exitCode, 0);
  assert.ok(protoRes.stdout.includes("p1: unverified (unknown probe kind toString)"));
  assert.ok(protoRes.stdout.includes("p2: unverified (unknown probe kind constructor)"));

  // F2: non-string truthy probe.kind (5, true) defers cleanly before lock/write.
  for (const kindVal of ["5", "true"]) {
    const badFile = join(home, `bad-${kindVal}.yaml`);
    const body = `version: 1\nupdated: 2026-12-24T00:00:00+00:00\nproviders:\n  - id: x\n    probe:\n      kind: ${kindVal}\n`;
    writeFileSync(badFile, body, { mode: 0o600 });
    const badRes = runLiveProbeCommand(["--assets", badFile, "--now", NOW], {
      env: makeEnv(home),
      home,
      ops: spyOps,
      samplers: {},
      hasAgy: () => false,
    });
    assert.equal(badRes.status, "defer", `expected defer for kind: ${kindVal}`);
    assert.equal(readFileSync(badFile, "utf8"), body);
  }
  assert.deepEqual(touched, []);
});

void test("invalid arguments are refused before any state is created", (t) => {
  const home = sandbox(t);
  const nested = join(home, "never-created", "assets.yaml");
  const touched: string[] = [];
  const baseOps = nodeAssetsFileOps();
  const ops: AssetsFileOps = {
    ...baseOps,
    mkdirp: (dir) => {
      touched.push(dir);
      baseOps.mkdirp(dir);
    },
    writeStaged: (dir, bytes, dur) => {
      touched.push(dir);
      return baseOps.writeStaged(dir, bytes, dur);
    },
  };
  for (const extra of [
    ["--provider"],
    ["unexpected"],
    ["--"],
    ["--", "--full"],
    ["--assets", ""],
    ["--assets", "", "--assets", nested],
    ["--ledger", ""],
    ["--ledger", "", "--ledger", join(home, "ledger.jsonl")],
  ]) {
    const result = runLiveProbeCommand(["--assets", nested, ...extra], {
      env: makeEnv(home),
      home,
      ops,
      hasAgy: () => false,
    });
    assert.equal(result.status, "handled");
    assert.ok(result.exitCode === 1 || result.exitCode === 2);
    assert.ok((result.stderr + result.stdout).includes("error:"));
  }
  assert.deepEqual(touched, []);
  assert.deepEqual(readdirSync(home), []);
});
