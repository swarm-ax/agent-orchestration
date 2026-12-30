import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { testCliEntry } from "../../tooling/test-cli-entry.ts";
import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { buildDiscoveryCache, discoveryCachePath, writeDiscoveryCache } from "./discovery.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CLI = testCliEntry();
const NATIVE = join(REPO_ROOT, "engine/src/native.ts");
const PY_ORCH = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");
const SHIM = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch");
const ENTRIES = [
  ["cli.ts", CLI],
  ["native.ts", NATIVE],
] as const;
const ENGINES = ["hybrid", "ts"] as const;

const MULTI_HARNESS_ASSETS = `version: 1
updated: 2026-12-25T00:00:00+00:00
providers:
  - { id: claude, status: ok, policy: normal, probe: { kind: claude } }
  - { id: claude_alt, status: ok, policy: normal, probe: { kind: claude } }
  - { id: codex, status: ok, policy: normal, probe: { kind: codex } }
  - { id: antigravity, status: ok, policy: normal, probe: { kind: antigravity } }
harnesses:
  t3:
    providers: { claude: {}, claude_alt: {}, codex: {}, antigravity: {} }
`;

const TWO_PROVIDER_ASSETS = `version: 1
updated: 2026-12-25T00:00:00+00:00
providers:
  - { id: claude, status: ok, policy: normal, probe: { kind: claude } }
  - { id: codex, status: ok, policy: normal, probe: { kind: codex } }
  - { id: antigravity, status: ok, policy: normal, probe: { kind: antigravity } }
harnesses:
  t3:
    providers: { claude: {}, codex: {}, antigravity: {} }
`;

function withTemp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-618-explicit-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function isoEnv(
  dir: string,
  assets: string,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const out: Record<string, string | undefined> = {
    ...process.env,
    T3_ACP_MCP_ENDPOINT: undefined,
    T3_ACP_MCP_NODE: undefined,
    T3_ACP_MCP_CALL: undefined,
    HOME: dir,
    XDG_STATE_HOME: join(dir, "state"),
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_CACHE_HOME: join(dir, "cache"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_ENGINE: undefined,
    AO_OFFLINE: undefined,
    AO_NATIVE: undefined,
    AO_BIN_PATH: undefined,
    _AO_RELEASED: undefined,
    _AO_HANDED_OFF: undefined,
    T3CODE_THREAD_ID: "t-618",
    T3_ENVIRONMENT_ID: undefined,
    AGENT_ORCHESTRATION_HARNESS: undefined,
    ...extra,
  };
  for (const [k, v] of Object.entries(out)) if (v === undefined) delete out[k];
  return out;
}

const runEntry = (entry: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) =>
  spawnSync(process.execPath, [entry, ...args], { cwd, env, encoding: "utf8" });

const runPy = (args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) =>
  spawnSync("python3", [PY_ORCH, ...args], {
    cwd,
    env: { ...env, AO_ENGINE: "python", _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });

const noteLines = (stderr: string): string[] =>
  stderr
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("note:"));

function writeCache(
  env: NodeJS.ProcessEnv,
  assetsYaml: string,
  providers: { id: string; can_run_child: boolean; models: string[] }[],
  source: "file" | "manual" = "file",
  now = new Date(),
): string {
  const path = discoveryCachePath({ harness: "t3", env });
  writeDiscoveryCache(
    path,
    buildDiscoveryCache({
      harness: "t3",
      source,
      assets: parseYaml(assetsYaml) as YamlMap,
      providers,
      now,
    }),
  );
  return path;
}

void test("§5.6: $CROSS_FAMILY_OFFERS produces 0 holds and 0 notes with and without fresh cache", () => {
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    writeFileSync(assets, MULTI_HARNESS_ASSETS, "utf8");
    const args = [
      "select",
      "--role",
      "reviewer",
      "--implementer",
      "claude-opus-5-5",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--available",
      "codex:gpt-6-2-sol,antigravity:gemini-4-neon",
    ];
    for (const withCache of [false, true]) {
      const stateDir = join(dir, withCache ? "state-cached" : "state-cold");
      const base = isoEnv(dir, assets, { XDG_STATE_HOME: stateDir });
      if (withCache) {
        writeCache(base, MULTI_HARNESS_ASSETS, [
          { id: "claude", can_run_child: true, models: ["claude-opus-5-5", "claude-sonnet-5-5"] },
          { id: "claude_alt", can_run_child: true, models: ["claude-opus-5-5"] },
          { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
          { id: "antigravity", can_run_child: true, models: ["gemini-4-neon"] },
        ]);
      }
      const py = runPy(args, dir, base);
      assert.equal(py.status, 0, py.stderr);
      for (const engine of ENGINES) {
        for (const [label, entry] of ENTRIES) {
          const res = runEntry(entry, args, dir, { ...base, AO_ENGINE: engine });
          assert.equal(
            res.status,
            py.status,
            `cache=${withCache} ${engine} ${label}: out=${res.stdout} err=${res.stderr}`,
          );
          assert.equal(res.stdout, py.stdout, `cache=${withCache} ${engine} ${label}: stdout`);
          assert.equal(res.stderr, "", `cache=${withCache} ${engine} ${label}: expected 0 notes`);
        }
      }
    }
  });
});

void test("select with an omitted sibling or discovery pool matches Python byte for byte", () => {
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    writeFileSync(assets, MULTI_HARNESS_ASSETS, "utf8");
    const args = [
      "select",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--available",
      "claude:claude-opus-5-5",
    ];
    for (const withCache of [false, true]) {
      const stateDir = join(dir, withCache ? "state-cached" : "state-cold");
      const base = isoEnv(dir, assets, { XDG_STATE_HOME: stateDir });
      if (withCache) {
        writeCache(base, MULTI_HARNESS_ASSETS, [
          { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
          { id: "claude_alt", can_run_child: true, models: ["claude-opus-5-5"] },
          { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
        ]);
      }
      const py = runPy(args, dir, base);
      assert.equal(py.status, 0, py.stderr);
      for (const engine of ENGINES) {
        for (const [label, entry] of ENTRIES) {
          const res = runEntry(entry, args, dir, { ...base, AO_ENGINE: engine });
          assert.equal(
            res.status,
            py.status,
            `cache=${withCache} ${engine} ${label}: out=${res.stdout} err=${res.stderr}`,
          );
          assert.equal(res.stdout, py.stdout, `cache=${withCache} ${engine} ${label}: stdout`);
          assert.equal(res.stderr, py.stderr, `cache=${withCache} ${engine} ${label}: stderr`);
        }
      }
    }
  });
});

void test("item select with explicit offers matches Python with an omitted sibling or disabled pool", () => {
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    const ledger = join(dir, "ledger.jsonl");
    writeFileSync(assets, MULTI_HARNESS_ASSETS, "utf8");
    const base = isoEnv(dir, assets);
    writeCache(base, MULTI_HARNESS_ASSETS, [
      { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
      { id: "claude_alt", can_run_child: true, models: ["claude-opus-5-5"] },
      { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
      { id: "antigravity", can_run_child: false, models: [] },
    ]);
    const review = ["--role", "reviewer", "--implementer", "gpt-6-2-sol"];
    const cases = [
      ["single review pool", "claude:claude-opus-5-5", review],
      [
        "review with repo flags",
        "claude:claude-opus-5-5",
        [...review, "--repo", "orchard", "--repo-dir", dir],
      ],
      [
        "review with rubric",
        "claude:claude-opus-5-5",
        [
          ...review,
          "--rubric",
          "size=1,uncertainty=1,deps=0,consequences=1,verification=1,coordination=0",
        ],
      ],
      [
        "all runnable review pools",
        "claude:claude-opus-5-5,claude_alt:claude-opus-5-5,codex:gpt-6-2-sol",
        review,
      ],
      ["implementer with omitted pools", "claude:claude-opus-5-5", ["--role", "implementer"]],
    ] as const;
    for (const [name, offers, flags] of cases) {
      const args = [
        "select",
        "--available",
        offers,
        "--complexity",
        "standard",
        "--risk",
        "low",
        "--ref",
        "item-17",
        "--run-id",
        "1234567890abcdef1234567890abcdef",
        ...flags,
      ];
      writeFileSync(ledger, "");
      const py = runPy(args, dir, base);
      assert.equal(py.status, 0, `${name}: ${py.stdout}${py.stderr}`);
      writeFileSync(ledger, "");
      const engine = runEntry(NATIVE, args, dir, { ...base, AO_ENGINE: "ts" });
      assert.deepEqual(
        [engine.status, engine.stdout, engine.stderr],
        [py.status, py.stdout, py.stderr],
        name,
      );
    }
  });
});

void test("§5.6: two-provider list without cache has 0 holds and 0 notes even with wider harnesses.t3.providers", () => {
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    writeFileSync(assets, TWO_PROVIDER_ASSETS, "utf8");
    const args = [
      "select",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--available",
      "claude:claude-opus-5-5,codex:gpt-6-2-sol",
    ];
    const base = isoEnv(dir, assets);
    const py = runPy(args, dir, base);
    assert.equal(py.status, 0, py.stderr);
    for (const engine of ENGINES) {
      for (const [label, entry] of ENTRIES) {
        const res = runEntry(entry, args, dir, { ...base, AO_ENGINE: engine });
        assert.equal(res.status, 0, `${engine} ${label}: out=${res.stdout} err=${res.stderr}`);
        assert.equal(res.stdout, py.stdout);
        assert.equal(res.stderr, "", `${engine} ${label}: expected 0 notes`);
      }
    }
  });
});

void test("§5.6: launch, escalate, and land-check have no false hold in hybrid and ts; differential stdout/exit", () => {
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    writeFileSync(assets, MULTI_HARNESS_ASSETS, "utf8");
    const spec = join(dir, "task.launch.yaml");
    writeFileSync(
      spec,
      "role: implementer\ncomplexity: standard\nrisk: low\ntask: test\navailable: claude:claude-opus-5-5\n",
      "utf8",
    );
    const base = isoEnv(dir, assets);
    writeCache(base, MULTI_HARNESS_ASSETS, [
      { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
      { id: "claude_alt", can_run_child: true, models: ["claude-opus-5-5"] },
      { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
    ]);
    const cmds: readonly (readonly [string, readonly string[]])[] = [
      [
        "escalate",
        "escalate --role implementer --ref item-1 --current claude:claude-opus-5-5@low --cause status --complexity standard --risk low --available claude:claude-opus-5-5 --dry-run".split(
          " ",
        ),
      ],
      ["launch spec", ["launch", "--no-probe", "--print-brief", spec]],
      [
        "land-check",
        "land-check --ref item-1 --risk low --available claude:claude-opus-5-5".split(" "),
      ],
    ];
    for (const [name, args] of cmds) {
      const py = runPy(args, dir, base);
      for (const engine of ENGINES) {
        const res = runEntry(CLI, args, dir, { ...base, AO_ENGINE: engine });
        assert.equal(
          res.status,
          py.status,
          `${name} ${engine}: ${res.status} !== ${py.status}\nout=${res.stdout}\nerr=${res.stderr}`,
        );
        assert.equal(res.stdout, py.stdout, `${name} ${engine}: stdout mismatch`);
        assert.equal(noteLines(res.stderr).length, 1, `${name} ${engine}: stderr=${res.stderr}`);
      }
    }
  });
});

void test("§5.6: selectItem preserves offlineNote on exit 0 and end-to-end through scripts/orch shim", () => {
  withTemp((dir) => {
    const assets = join(dir, "assets.yaml");
    writeFileSync(assets, MULTI_HARNESS_ASSETS, "utf8");
    const wrapper = join(dir, "engine-wrapper");
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, "utf8");
    chmodSync(wrapper, 0o755);

    // 1. selectItem preserves AO_OFFLINE=1 note on exit 0
    const offEnv = isoEnv(dir, assets, {
      AO_ENGINE: "ts",
      AO_OFFLINE: "1",
      XDG_STATE_HOME: join(dir, "state-off"),
    });
    writeCache(
      offEnv,
      MULTI_HARNESS_ASSETS,
      [
        { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
        { id: "claude_alt", can_run_child: true, models: ["claude-opus-5-5"] },
        { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
      ],
      "file",
      new Date("2020-01-01T00:00:00.000Z"),
    );
    const itemRes = runEntry(
      CLI,
      [
        "select",
        "--role",
        "reviewer",
        "--implementer",
        "claude-opus-5-5",
        "--complexity",
        "standard",
        "--risk",
        "low",
        "--ref",
        "item-off",
        "--repo",
        "demo",
      ],
      dir,
      offEnv,
    );
    assert.equal(itemRes.status, 0, `${itemRes.stdout}\n${itemRes.stderr}`);
    assert.ok(
      itemRes.stderr.includes("using expired t3 discovery cache under AO_OFFLINE=1"),
      `selectItem dropped offlineNote: stderr=${JSON.stringify(itemRes.stderr)}`,
    );

    // 2. End-to-end through scripts/orch launcher/shim:
    //    - $CROSS_FAMILY_OFFERS -> exit 0, 0 notes, matches Python
    //    - omitted sibling -> exit 0, matches both Python streams
    //    - invalid flags & args after `--` -> match Python exit 2, 0 notes
    //    - released check -> setup note on stderr only, no cache write
    const shimEnv = isoEnv(dir, assets, {
      AO_ENGINE: "ts",
      AO_BIN_PATH: wrapper,
      XDG_STATE_HOME: join(dir, "state-shim"),
    });
    writeCache(shimEnv, MULTI_HARNESS_ASSETS, [
      { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
      { id: "claude_alt", can_run_child: true, models: ["claude-opus-5-5"] },
      { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
    ]);
    const runShim = (args: readonly string[], env: NodeJS.ProcessEnv) =>
      spawnSync("/bin/sh", [SHIM, ...args], { cwd: dir, env, encoding: "utf8" });

    const crossArgs = [
      "select",
      "--role",
      "reviewer",
      "--implementer",
      "claude-opus-5-5",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--available",
      "codex:gpt-6-2-sol",
    ];
    const shimCross = runShim(crossArgs, shimEnv);
    const pyCross = runPy(crossArgs, dir, shimEnv);
    assert.equal(shimCross.status, 0, `${shimCross.stdout}\n${shimCross.stderr}`);
    assert.equal(shimCross.stdout, pyCross.stdout);
    assert.equal(shimCross.stderr, "");

    const sibArgs = [
      "select",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--available",
      "claude:claude-opus-5-5",
    ];
    const shimSib = runShim(sibArgs, shimEnv);
    const pySib = runPy(sibArgs, dir, shimEnv);
    assert.equal(shimSib.status, 0, `${shimSib.stdout}\n${shimSib.stderr}`);
    assert.equal(shimSib.stdout, pySib.stdout);
    assert.equal(shimSib.stderr, pySib.stderr);

    for (const badArgs of [
      ["select", "--bogus", "--available", "claude:claude-opus-5-5"],
      ["select", "--available", "claude:claude-opus-5-5", "--", "--bogus"],
    ]) {
      const s = runShim(badArgs, shimEnv);
      const p = runPy(badArgs, dir, shimEnv);
      assert.equal(s.status, p.status);
      assert.equal(s.stdout, p.stdout);
      assert.equal(s.stderr, p.stderr);
    }

    const relEnv = isoEnv(dir, assets, {
      AO_BIN_PATH: wrapper,
      XDG_STATE_HOME: join(dir, "state-rel"),
    });
    const relCache = discoveryCachePath({ harness: "t3", env: relEnv });
    const shimCheck = runShim(["check"], relEnv);
    assert.ok(!shimCheck.stdout.includes("discover"), shimCheck.stdout);
    assert.equal(shimCheck.status, 0, shimCheck.stderr);
    assert.equal(shimCheck.stderr.split("discover --hook").length, 2, shimCheck.stderr);
    assert.equal(existsSync(relCache), false);
  });
});
