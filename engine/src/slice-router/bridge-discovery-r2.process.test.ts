import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { CLI_ENTRY, runCliInProcess } from "../../tooling/in-process-cli.ts";
import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { buildDiscoveryCache, discoveryCachePath, writeDiscoveryCache } from "../host/discovery.ts";
import { applyDiscoveryBridge } from "./bridge-discovery.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CLI = CLI_ENTRY;
const NATIVE = join(REPO_ROOT, "engine/src/native.ts");
const PY_ORCH = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");
const ENTRIES = [
  ["cli.ts", CLI],
  ["native.ts", NATIVE],
] as const;
const ENGINES = ["hybrid", "ts"] as const;

const SIBLING_ASSETS = `version: 1
updated: 2026-12-25T00:00:00+00:00
providers:
  - id: claude
    status: ok
    probe: { kind: claude }
    models: [claude-opus-5-5]
  - id: claude_extra
    status: ok
    probe: { kind: claude }
    models: [claude-opus-5-5]
  - id: codex
    status: ok
    probe: { kind: codex }
    models: [gpt-6-2-sol]
`;

const NO_SIB_ASSETS = `version: 1
updated: 2026-12-25T00:00:00+00:00
providers:
  - id: claude
    status: ok
    probe: { kind: claude }
    models: [claude-opus-5-5]
  - id: codex
    status: ok
    probe: { kind: codex }
    models: [gpt-6-2-sol]
`;

const AV = ["--available", "claude:claude-opus-5-5"] as const;
const URL_REF = "https://github.com/org/repo/pull/1";
const ESC = [
  "escalate",
  "--role",
  "implementer",
  "--ref",
  "item-1",
  "--current",
  "claude:claude-opus-5-5@low",
  "--cause",
  "status",
] as const;

type Fx = { dir: string; sib: string; noSib: string; spec: string; partialSpec: string };

async function withFixtures(fn: (fx: Fx) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ao-bridge-r2-"));
  try {
    const sib = join(dir, "sibling.yaml");
    const noSib = join(dir, "nosib.yaml");
    const spec = join(dir, "task.launch.yaml");
    const partialSpec = join(dir, "partial.launch.yaml");
    writeFileSync(sib, SIBLING_ASSETS, "utf8");
    writeFileSync(noSib, NO_SIB_ASSETS, "utf8");
    writeFileSync(spec, "role: implementer\ncomplexity: standard\nrisk: low\ntask: test\n", "utf8");
    writeFileSync(
      partialSpec,
      "role: implementer\ncomplexity: standard\nrisk: low\ntask: test\navailable: claude:claude-opus-5-5\n",
      "utf8",
    );
    await fn({ dir, sib, noSib, spec, partialSpec });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function isoEnv(
  dir: string,
  assets: string | undefined,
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
    T3CODE_THREAD_ID: "t-r2",
    T3_ENVIRONMENT_ID: undefined,
    AGENT_ORCHESTRATION_HARNESS: undefined,
    ...extra,
  };
  for (const [k, v] of Object.entries(out)) if (v === undefined) delete out[k];
  return out;
}

const runEntry = (entry: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) =>
  runCliInProcess(args, { entry, cwd, env });

const runPy = (args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) =>
  spawnSync("python3", [PY_ORCH, ...args], {
    cwd,
    env: { ...env, AO_ENGINE: "python", _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });

function writeFreshCache(stateDir: string, assetsYaml: string): string {
  const cache = discoveryCachePath({ harness: "t3", env: { XDG_STATE_HOME: stateDir } });
  writeDiscoveryCache(
    cache,
    buildDiscoveryCache({
      harness: "t3",
      source: "file",
      assets: parseYaml(assetsYaml) as YamlMap,
      now: new Date(),
      providers: [
        { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
        { id: "claude_extra", can_run_child: true, models: ["claude-opus-5-5"] },
        { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
      ],
    }),
  );
  return cache;
}

function assertInjects(
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  cache: string,
  label: string,
): void {
  const res = applyDiscoveryBridge(argv, { env, cwd, stdout: () => {}, stderr: () => {} });
  assert.equal(res.status, "run", `${label}: got ${res.status}`);
  const idx = res.argv.indexOf("--available");
  assert.ok(idx >= 0 && res.argv[idx + 1] === `@${cache}`, `${label}: ${res.argv.join(" ")}`);
  const sep = res.argv.indexOf("--");
  if (sep >= 0) assert.ok(idx < sep, `${label}: --available must precede --`);
}

async function assertMatchesPy(
  entry: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  label: string,
): Promise<void> {
  const a = await runEntry(entry, args, cwd, env);
  const e = runPy(args, cwd, env);
  assert.equal(
    a.status,
    e.status,
    `${label}: ${a.status} !== ${e.status}\nout=${a.stdout}\nerr=${a.stderr}\npyOut=${e.stdout}\npyErr=${e.stderr}`,
  );
  assert.equal(a.stdout, e.stdout, `${label}: stdout mismatch`);
  assert.equal(a.stderr, e.stderr, `${label}: stderr mismatch`);
}

void test("R2-1: URL in --ref keeps hold and cache injection active on all four guarded commands", async () => {
  await withFixtures(async (fx) => {
    const sel = ["select", "--ref", URL_REF, "--complexity", "standard", "--risk", "low"];
    const land = ["land-check", "--ref", URL_REF, "--risk", "low"];
    const esc = [
      "escalate",
      "--role",
      "implementer",
      "--ref",
      URL_REF,
      "--current",
      "claude:claude-opus-5-5@low",
      "--cause",
      "status",
    ];
    const launch = ["launch", "--ref", URL_REF];
    const held: readonly (readonly [string, readonly string[]])[] = [
      ["select URL", [...sel, ...AV]],
      [
        "select URL=",
        ["select", `--ref=${URL_REF}`, "--complexity", "standard", "--risk", "low", ...AV],
      ],
      ["land-check URL", [...land, ...AV]],
      ["escalate URL", [...esc, ...AV]],
      ["launch URL", [...launch, ...AV, fx.spec]],
    ];
    const inject: readonly (readonly [string, readonly string[]])[] = [
      ["select URL", sel],
      ["land-check URL", land],
      ["escalate URL", esc],
      ["launch URL", [...launch, fx.spec]],
    ];
    for (const engine of ENGINES) {
      const env = isoEnv(fx.dir, fx.sib, { AO_ENGINE: engine });
      for (const [label, args] of held) {
        const r = await runEntry(CLI, args, fx.dir, env);
        const py = runPy(args, fx.dir, env);
        assert.equal(r.status, py.status, `${engine} ${label}: out=${r.stdout} err=${r.stderr}`);
        assert.equal(r.stdout, py.stdout, `${engine} ${label}: stdout mismatch`);
        if (args[0] === "select") assert.equal(r.stderr, py.stderr, label);
        else
          assert.ok(
            r.stderr.includes("active sibling account(s) omitted"),
            `${label}: ${r.stderr}`,
          );
      }
      const noCache = await runEntry(NATIVE, sel, fx.dir, env);
      assert.equal(noCache.status, 1, `${engine} native select URL missing cache`);
      assert.ok(noCache.stdout.includes("scripts/orch discover"), noCache.stdout);
      const stateDir = join(fx.dir, `state-r21-${engine}`);
      const cache = writeFreshCache(stateDir, SIBLING_ASSETS);
      const cEnv = isoEnv(fx.dir, fx.sib, { AO_ENGINE: engine, XDG_STATE_HOME: stateDir });
      for (const [label, args] of inject)
        assertInjects(args, fx.dir, cEnv, cache, `${engine} ${label}`);
    }
  });
});

void test("R2-2: unique prefixes, repeated single-value flags, and dash values stay guarded; proven errors defer", async () => {
  await withFixtures(async (fx) => {
    const sel = ["--complexity", "standard", "--risk", "low"];
    const guardedHold: readonly (readonly [string, readonly string[]])[] = [
      ["--complex", ["select", "--complex", "standard", "--risk", "low", ...AV]],
      ["--exclude", ["select", "--exclude", "codex", ...sel, ...AV]],
      ["escalate --dry", [...ESC, "--dry", ...AV]],
      ["escalate --repo", [...ESC, "--repo", "myrepo", ...AV]],
      ["--harn", ["--harn", "t3", "select", ...sel, ...AV]],
      ["--ha", ["--ha", "t3", "select", ...sel, ...AV]],
      [
        "land-check --ri --repo-",
        ["land-check", "--ref", "item-1", "--ri", "low", "--repo-", "myrepo", ...AV],
      ],
      [
        "escalate req prefixes",
        [
          "escalate",
          "--rol",
          "implementer",
          "--ref",
          "item-1",
          "--cur",
          "claude:claude-opus-5-5@low",
          "--cau",
          "status",
          "--av",
          "claude:claude-opus-5-5",
        ],
      ],
      ["repeated --role", ["select", "--role", "reviewer", "--role", "implementer", ...sel, ...AV]],
      ["repeated --ref", ["land-check", "--ref", "a", "--ref", "b", "--risk", "low", ...AV]],
      ["repeated --findings", [...ESC, "--findings", "1", "--findings", "2", ...AV]],
      ["dash -1", ["select", "--ref", "-1", ...sel, ...AV]],
      ["dash -", ["select", "--ref", "-", ...sel, ...AV]],
      ["dash space", ["select", "--ref", "-foo bar", ...sel, ...AV]],
      ["dash inline =", ["select", "--ref=--bogus", ...sel, ...AV]],
      ["--findings -1", [...ESC, "--findings", "-1", ...AV]],
      ["--paths -1", ["select", "--paths", "-1", ...sel, ...AV]],
    ];
    const guardedInject: readonly (readonly [string, readonly string[]])[] = [
      ["--complex", ["select", "--complex", "standard", "--risk", "low"]],
      ["--harn", ["--harn", "t3", "select", ...sel]],
      ["repeated --role", ["select", "--role", "implementer", "--role", "reviewer", ...sel]],
      ["dash -1", ["select", "--ref", "-1", ...sel]],
      ["escalate --repo", [...ESC, "--repo", "myrepo"]],
    ];
    const provenErrors: readonly (readonly [string, readonly string[]])[] = [
      ["unknown flag", ["select", "--bogus", ...AV]],
      ["ambig select --re", ["select", "--re", "item-1", ...AV]],
      [
        "ambig escalate --re",
        [
          "escalate",
          "--role",
          "implementer",
          "--re",
          "item-1",
          "--current",
          "a:b@low",
          "--cause",
          "status",
          ...AV,
        ],
      ],
      [
        "ambig land-check --rep",
        ["land-check", "--ref", "item-1", "--risk", "low", "--rep", "myrepo", ...AV],
      ],
      ["ambig root --h", ["--h", "t3", "select", ...AV]],
      ["missing value", ["select", "--role"]],
      ["value looks like option", ["select", "--ref", "-x", ...AV]],
      ["bad choice", ["select", "--complexity", "nope", "--risk", "low", ...AV]],
      [
        "missing req counting prefixes",
        [
          "escalate",
          "--rol",
          "implementer",
          "--cur",
          "a:b@low",
          "--cau",
          "status",
          "--av",
          "claude:claude-opus-5-5",
        ],
      ],
      ["land-check missing --risk", ["land-check", "--ref", "item-1", ...AV]],
    ];

    const env = isoEnv(fx.dir, fx.sib, { AO_ENGINE: "ts" });
    for (const [label, args] of guardedHold) {
      let err = "";
      const res = applyDiscoveryBridge(args, {
        env,
        cwd: fx.dir,
        stdout: () => {},
        stderr: (s) => (err += s),
      });
      assert.equal(res.status, "run", `${label}: expected advisory run, got ${res.status}`);
      if (args.includes("select")) assert.equal(err, "", label);
      else assert.ok(err.includes("active sibling account(s) omitted"), `${label}: ${err}`);
    }
    const stateDir = join(fx.dir, "state-r22");
    const cache = writeFreshCache(stateDir, SIBLING_ASSETS);
    const cEnv = isoEnv(fx.dir, fx.sib, { AO_ENGINE: "hybrid", XDG_STATE_HOME: stateDir });
    for (const [label, args] of guardedInject) assertInjects(args, fx.dir, cEnv, cache, label);
    for (const [label, args] of provenErrors) await assertMatchesPy(CLI, args, fx.dir, env, label);
  });
});

void test("R2-3: launch -- <spec> stays guarded on hold and cache injection; 2 tokens after -- defers", async () => {
  await withFixtures(async (fx) => {
    const dashSpec = join(fx.dir, "-dash.launch.yaml");
    writeFileSync(
      dashSpec,
      "role: implementer\ncomplexity: standard\nrisk: low\ntask: test\navailable: claude:claude-opus-5-5\n",
      "utf8",
    );
    const heldArgs: readonly (readonly [string, readonly string[]])[] = [
      ["launch --available -- spec", ["launch", ...AV, "--", fx.spec]],
      ["launch -- partial spec", ["launch", "--", fx.partialSpec]],
      ["launch --no-probe -- partial spec", ["launch", "--no-probe", "--", fx.partialSpec]],
      ["launch -- -dash spec", ["launch", "--", dashSpec]],
    ];
    for (const engine of ENGINES) {
      const env = isoEnv(fx.dir, fx.sib, { AO_ENGINE: engine });
      for (const [eLabel, entry] of ENTRIES) {
        for (const [label, args] of heldArgs) {
          const r = await runEntry(entry, args, fx.dir, env);
          const py = runPy(args, fx.dir, env);
          assert.equal(
            r.status,
            py.status,
            `${engine} ${eLabel} ${label}: out=${r.stdout} err=${r.stderr}`,
          );
          assert.equal(r.stdout, py.stdout, `${engine} ${eLabel} ${label}: stdout mismatch`);
          assert.ok(
            r.stderr.includes("active sibling account(s) omitted"),
            `${label}: ${r.stderr}`,
          );
        }
      }
      await assertMatchesPy(
        CLI,
        ["launch", ...AV, "--", "--assets", fx.noSib],
        fx.dir,
        env,
        `${engine} 2pos after --`,
      );
      const stateDir = join(fx.dir, `state-r23-${engine}`);
      const cache = writeFreshCache(stateDir, SIBLING_ASSETS);
      const cEnv = isoEnv(fx.dir, fx.sib, { AO_ENGINE: engine, XDG_STATE_HOME: stateDir });
      assertInjects(["launch", "--", fx.spec], fx.dir, cEnv, cache, `${engine} launch -- spec`);
    }
  });
});

void test("assets tilde expansion (~/) and missing/unexpandable explicit --assets passthrough", async () => {
  await withFixtures(async (fx) => {
    writeFileSync(join(fx.dir, "alt-sib.yaml"), SIBLING_ASSETS, "utf8");
    writeFileSync(join(fx.dir, "alt-nosib.yaml"), NO_SIB_ASSETS, "utf8");
    const capsFile = join(fx.dir, "caps.json");
    writeFileSync(
      capsFile,
      JSON.stringify({
        providers: [
          { providerInstanceId: "claude", canRunChildTask: true, models: ["claude-opus-5-5"] },
          { providerInstanceId: "codex", canRunChildTask: true, models: ["gpt-6-2-sol"] },
        ],
      }),
      "utf8",
    );
    const sel = ["--complexity", "standard", "--risk", "low"];
    for (const engine of ENGINES) {
      const noSibEnv = isoEnv(fx.dir, fx.noSib, { AO_ENGINE: engine });
      for (const [eLabel, entry] of ENTRIES) {
        const advArgs = ["select", "--assets", "~/alt-sib.yaml", ...sel, ...AV];
        const adv = await runEntry(entry, advArgs, fx.dir, noSibEnv);
        const pyAdv = runPy(advArgs, fx.dir, noSibEnv);
        assert.equal(
          adv.status,
          pyAdv.status,
          `${engine} ${eLabel} ~/alt-sib: ${adv.stdout} ${adv.stderr}`,
        );
        assert.equal(adv.stdout, pyAdv.stdout);
        assert.equal(adv.stderr, pyAdv.stderr);
      }
      const sibEnv = isoEnv(fx.dir, fx.sib, { AO_ENGINE: engine });
      await assertMatchesPy(
        CLI,
        ["select", "--assets", "~/alt-nosib.yaml", ...sel, ...AV],
        fx.dir,
        sibEnv,
        `${engine} ~/alt-nosib`,
      );

      const stateDir = join(fx.dir, `state-tilde-${engine}`);
      const tEnv = isoEnv(fx.dir, fx.sib, { AO_ENGINE: engine, XDG_STATE_HOME: stateDir });
      const miss = await runEntry(
        CLI,
        ["select", "--assets", "~/alt-nosib.yaml", ...sel],
        fx.dir,
        tEnv,
      );
      assert.equal(miss.status, 1, miss.stdout);
      assert.ok(miss.stdout.includes("--assets '~/alt-nosib.yaml'"), miss.stdout);
      const disc = await runEntry(
        CLI,
        ["discover", "--harness", "t3", "--from", capsFile, "--assets", "~/alt-nosib.yaml"],
        fx.dir,
        tEnv,
      );
      assert.equal(disc.status, 0, `${disc.stdout}\n${disc.stderr}`);
      const ok = await runEntry(
        CLI,
        ["select", "--assets", "~/alt-nosib.yaml", ...sel],
        fx.dir,
        tEnv,
      );
      assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);

      for (const bad of ["~other/alt.yaml", "~/missing.yaml", join(fx.dir, "missing.yaml")]) {
        await assertMatchesPy(
          CLI,
          ["select", "--assets", bad, ...sel],
          fx.dir,
          sibEnv,
          `${engine} ${bad} no-avail`,
        );
        await assertMatchesPy(
          CLI,
          ["select", "--assets", bad, ...sel, ...AV],
          fx.dir,
          sibEnv,
          `${engine} ${bad} avail`,
        );
      }
      const noHome = isoEnv(fx.dir, fx.sib, { AO_ENGINE: engine, HOME: undefined });
      await assertMatchesPy(
        CLI,
        ["select", "--assets", "~/alt-sib.yaml", ...sel],
        fx.dir,
        noHome,
        `${engine} no-HOME`,
      );
    }
  });
});

void test("ACP discovers the T3 capture and the bridge holds on differing local offers", async () => {
  await withFixtures(async ({ dir, noSib }) => {
    const env = isoEnv(dir, noSib, {
      AO_ENGINE: "ts",
      T3CODE_THREAD_ID: undefined,
      T3_ACP_MCP_ENDPOINT: "http://localhost",
      T3_ACP_MCP_NODE: "fixture",
      CODEX_THREAD_ID: "local-thread",
      AO_DISCOVERY_FILE: undefined,
    });
    const argv = ["select", "--ref", URL_REF, "--complexity", "standard", "--risk", "low"];
    const cache = writeFreshCache(env.XDG_STATE_HOME ?? "", NO_SIB_ASSETS);
    assertInjects(argv, dir, env, cache, "hosted Codex");

    const local = discoveryCachePath({ harness: "codex", env });
    writeDiscoveryCache(
      local,
      buildDiscoveryCache({
        harness: "codex",
        source: "file",
        assets: parseYaml(NO_SIB_ASSETS) as YamlMap,
        providers: [{ id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] }],
      }),
    );
    const result = await runEntry(CLI, argv, dir, env);
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stdout.includes(cache), result.stdout);
    assert.ok(result.stdout.includes(local), result.stdout);
    assert.ok(result.stdout.includes("AGENT_ORCHESTRATION_HARNESS=t3 scripts/orch select"));
  });
});

void test("ACP bridge refresh checks new export offers against the local capture", async () => {
  await withFixtures(({ dir, noSib }) => {
    const file = join(dir, "export.json");
    const env = isoEnv(dir, noSib, {
      AO_ENGINE: "ts",
      AO_HARNESS_DISCOVERY_FILE: file,
      AO_DISCOVERY_FILE: undefined,
      T3CODE_THREAD_ID: undefined,
      T3_ACP_MCP_ENDPOINT: "http://localhost",
      T3_ACP_MCP_NODE: "fixture",
      CODEX_THREAD_ID: "local-thread",
    });
    const argv = ["select", "--ref", URL_REF, "--complexity", "standard", "--risk", "low"];
    const host = discoveryCachePath({ harness: "t3", env });
    const local = discoveryCachePath({ harness: "codex", env });
    const providers = [
      { id: "codex", canRunChildTask: true, models: ["gpt-6-2-sol"] },
      { id: "claude", canRunChildTask: true, models: ["claude-opus-5-5"] },
    ];
    const assets = parseYaml(NO_SIB_ASSETS) as YamlMap;
    writeDiscoveryCache(
      local,
      buildDiscoveryCache({
        harness: "codex",
        source: "hook",
        assets,
        providers: providers.map((row) => ({ ...row, can_run_child: true })),
      }),
    );
    writeFileSync(file, JSON.stringify({ providers }));
    assertInjects(argv, dir, env, host, "first export");
    writeFileSync(
      file,
      JSON.stringify({ providers: [{ ...providers[0], models: ["updated"] }, providers[1]] }),
    );
    let stdout = "";
    const result = applyDiscoveryBridge(argv, {
      env,
      cwd: dir,
      stdout: (value) => {
        stdout += value;
      },
      stderr: () => {},
    });
    assert.deepEqual(result, { status: "exit", code: 1 });
    assert.ok(stdout.includes(host), stdout);
    assert.ok(stdout.includes(local), stdout);
  });
});
