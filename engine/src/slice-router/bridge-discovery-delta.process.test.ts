import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { buildDiscoveryCache, discoveryCachePath, writeDiscoveryCache } from "../host/discovery.ts";
import { applyDiscoveryBridge, prepareBridgeArgv } from "./bridge-discovery.ts";
import { runPorted } from "./wire.ts";

const UNPINNED_ASSETS_YAML = `providers:
  - id: claude
    type: subscription
    models: [claude-opus-5-5]
  - id: codex
    type: subscription
    models: [gpt-6-2-sol]
harnesses:
  t3:
    providers:
      claude: [claude-opus-5-5]
      codex: [gpt-6-2-sol]
  codex:
    providers:
      codex: [gpt-6-2-sol]
`;

function makePythonShim(dir: string): { binDir: string; logFile: string } {
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const logFile = join(dir, "py-argv.json");
  const shim = join(binDir, "python3");
  writeFileSync(
    shim,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const idx = args.findIndex((a) => a === "--cli" || a.endsWith("orch.py"));
const cmdArgs = idx >= 0 ? args.slice(idx + 1) : args;
fs.writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(cmdArgs));
process.stdout.write("shim-ok\\n");
`,
    "utf8",
  );
  chmodSync(shim, 0o755);
  return { binDir, logFile };
}

function isoEnv(
  dir: string,
  assets: string,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {
    ...process.env,
    HOME: dir,
    XDG_STATE_HOME: join(dir, "state"),
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_CACHE_HOME: join(dir, "cache"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    ...extra,
  };
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete out[k];
  }
  return out;
}

const ENGINE_ROOT = resolve(import.meta.dirname, "../..");
const ASSETS_YAML = `preferences:
  runtime:
    engine: hybrid
providers:
  - id: claude
    type: subscription
    models: [claude-opus-5-5]
  - id: codex
    type: subscription
    models: [gpt-6-2-sol]
harnesses:
  t3:
    providers:
      claude: [claude-opus-5-5]
      codex: [gpt-6-2-sol]
  codex:
    providers:
      codex: [gpt-6-2-sol]
`;

async function withTemp(
  fn: (dir: string, assets: string, assetsMap: YamlMap) => Promise<void> | void,
) {
  const dir = mkdtempSync(join(tmpdir(), "ao-b2-delta-"));
  try {
    const assets = join(dir, "assets.yaml");
    writeFileSync(assets, ASSETS_YAML, "utf8");
    const assetsMap = parseYaml(ASSETS_YAML) as YamlMap;
    await fn(dir, assets, assetsMap);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("R5: wire.ts follow and answer keep real command and pass --harness only to Python", async () => {
  await withTemp(async (dir, assets, assetsMap) => {
    const env = {
      HOME: dir,
      XDG_STATE_HOME: join(dir, "state"),
      AGENT_ORCHESTRATION_ASSETS: assets,
      CODEX_THREAD_ID: "c-delta-1",
      AO_ENGINE: "hybrid",
    };
    const cache = discoveryCachePath({ harness: "codex", env });
    writeDiscoveryCache(
      cache,
      buildDiscoveryCache({
        harness: "codex",
        source: "file",
        assets: assetsMap,
        providers: [{ id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] }],
      }),
    );

    let followArgv: readonly string[] | undefined;
    let followPrefix: readonly string[] | undefined;
    const rcFollow = await runPorted(["review-round", "--ref", "item-1"], {
      native: false,
      node: true,
      env: { ...env, AO_ENGINE: "ts" },
      cwd: dir,
      load: () => Promise.resolve(() => ({ status: "defer", reason: "unused" })),
      beforeRun: applyDiscoveryBridge,
      follow: new Map([
        [
          "review-round",
          (argv, _ctx, py) => {
            followArgv = argv;
            followPrefix = py;
            return Promise.resolve(0);
          },
        ],
      ]),
    });
    assert.equal(rcFollow, 0);
    assert.deepEqual(followArgv, ["--ref", "item-1", "--available", `@${cache}`]);
    assert.deepEqual(followPrefix, ["--harness", "codex"]);

    let dispatchedCmd: string | undefined;
    let dispatchedArgv: readonly string[] | undefined;
    let shadowPyArgv: readonly string[] | undefined;
    const rcAnswer = await runPorted(["board"], {
      native: false,
      node: true,
      env: { ...env, AO_ENGINE: "ts" },
      cwd: dir,
      beforeRun: applyDiscoveryBridge,
      stdout: () => {},
      stderr: () => {},
      load: () =>
        Promise.resolve((cmd, argv) => {
          dispatchedCmd = cmd;
          dispatchedArgv = argv;
          return { status: "handled", exitCode: 0, stdout: "ok\n", stderr: "" };
        }),
    });
    assert.equal(rcAnswer, 0);
    assert.equal(dispatchedCmd, "board");
    assert.deepEqual(dispatchedArgv, ["--available", `@${cache}`]);

    const rcShadow = await runPorted(["classify"], {
      native: false,
      node: true,
      env: { ...env, AO_ENGINE_SHADOW: "1" },
      cwd: dir,
      proven: new Set(["classify"]),
      random: () => 0,
      beforeRun: (argv) => ({
        status: "run",
        argv: [...argv, "--available", `@${cache}`],
        pythonPrefix: ["--harness", "codex"],
      }),
      stdout: () => {},
      stderr: () => {},
      load: () =>
        Promise.resolve((cmd, argv) => {
          dispatchedCmd = cmd;
          dispatchedArgv = argv;
          return { status: "handled", exitCode: 0, stdout: "ok\n", stderr: "" };
        }),
      python: (argv) => {
        shadowPyArgv = argv;
        return { code: 0, stdout: Buffer.from("ok\n"), stderr: Buffer.alloc(0), ms: 1 };
      },
    });
    assert.equal(rcShadow, 0);
    assert.equal(dispatchedCmd, "classify");
    assert.deepEqual(dispatchedArgv, ["--available", `@${cache}`]);
    assert.deepEqual(shadowPyArgv, ["--harness", "codex", "classify", "--available", `@${cache}`]);
  });
});

void test("R6: bridge does not inject cache when launch boolean flags precede spec with available:", async () => {
  await withTemp((dir, assets, assetsMap) => {
    const t3Env = {
      HOME: dir,
      XDG_STATE_HOME: join(dir, "state"),
      AGENT_ORCHESTRATION_ASSETS: assets,
      T3_THREAD_ID: "t-delta-1",
      AO_ENGINE: "hybrid",
    };
    const t3Cache = discoveryCachePath({ harness: "t3", env: t3Env });
    writeDiscoveryCache(
      t3Cache,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        assets: assetsMap,
        providers: [
          { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
          { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
        ],
      }),
    );
    const specAvail = join(dir, "avail.launch.yaml");
    writeFileSync(specAvail, "available: claude:claude-opus-5-5,codex:gpt-6-2-sol\n", "utf8");
    const argvAvail = [
      "launch",
      "--no-probe",
      "--print-brief",
      "--full",
      "--doc-review",
      "--no-doc-review",
      specAvail,
    ];
    assert.deepEqual(prepareBridgeArgv(argvAvail, { env: t3Env, cwd: dir }), {
      status: "run",
      argv: argvAvail,
    });

    const specCross = join(dir, "cross.launch.yaml");
    writeFileSync(specCross, "harness: codex\n", "utf8");
    const argvCross = ["launch", "--no-probe", specCross];
    assert.deepEqual(prepareBridgeArgv(argvCross, { env: t3Env, cwd: dir }), {
      status: "run",
      argv: argvCross,
    });
  });
});

void test("R7: native entrypoint handles discover without falling through to Python", async () => {
  await withTemp((dir, assets) => {
    const caps = join(dir, "caps.json");
    writeFileSync(
      caps,
      JSON.stringify({
        providers: [
          { providerInstanceId: "claude", canRunChildTask: true, models: ["claude-opus-5-5"] },
          { providerInstanceId: "codex", canRunChildTask: true, models: ["gpt-6-2-sol"] },
        ],
      }),
      "utf8",
    );
    const r = spawnSync(
      process.execPath,
      [join(ENGINE_ROOT, "src/native.ts"), "discover", "--harness", "t3", "--from", caps],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: dir,
          XDG_STATE_HOME: join(dir, "state"),
          AGENT_ORCHESTRATION_ASSETS: assets,
        },
      },
    );
    assert.equal(r.status, 0, `stdout=${r.stdout} stderr=${r.stderr}`);
    assert.ok(r.stdout.includes("ok: saved t3 discovery"), r.stdout);
    assert.ok(!r.stderr.includes("invalid choice"), r.stderr);
  });
});

void test("B2a §5.5: bridge probe advisory save never holds and RELEASED check skips beforeRun", async () => {
  await withTemp(async (dir, assets) => {
    const t3Env = {
      HOME: dir,
      XDG_STATE_HOME: join(dir, "state"),
      AGENT_ORCHESTRATION_ASSETS: assets,
      T3CODE_THREAD_ID: "t-b2a-1",
      AO_ENGINE: "hybrid",
    };
    const badCaps = join(dir, "bad-caps.json");
    writeFileSync(
      badCaps,
      JSON.stringify({
        providers: [
          { providerInstanceId: "claude", canRunChildTask: true, models: ["claude-opus-5-5"] },
        ],
      }),
      "utf8",
    );
    const cache = discoveryCachePath({ harness: "t3", env: t3Env });
    writeDiscoveryCache(
      cache,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        providers: [
          { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
          { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
        ],
      }),
    );
    let errText = "";
    const probeRes = prepareBridgeArgv(["probe", "--available", `@${badCaps}`], {
      env: t3Env,
      cwd: dir,
      stderr: (t) => {
        errText += t;
      },
    });
    assert.equal(probeRes.status, "run");
    assert.ok(errText.startsWith("note:"), errText);
    assert.ok(!errText.includes("scripts/orch discover"), errText);

    const unpinnedAssets = join(dir, "assets-unpinned.yaml");
    writeFileSync(unpinnedAssets, UNPINNED_ASSETS_YAML, "utf8");
    let beforeRunCalled = false;
    let outText = "";
    const rcCheck = await runPorted(["check", "--available", `@${badCaps}`], {
      native: false,
      node: true,
      env: {
        ...t3Env,
        AGENT_ORCHESTRATION_ASSETS: unpinnedAssets,
        AO_ENGINE: undefined,
        _AO_RELEASED: "1",
      },
      cwd: dir,
      random: () => 1,
      python: () => ({ code: 0, stdout: Buffer.from("ok: check\n"), stderr: Buffer.alloc(0) }),
      beforeRun: (argv, ctx) => {
        beforeRunCalled = true;
        return applyDiscoveryBridge(argv, ctx);
      },
      stdout: (t) => {
        outText += t;
      },
      stderr: () => {},
      load: () =>
        Promise.resolve(() => ({
          status: "handled",
          exitCode: 0,
          stdout: "ok: check\n",
          stderr: "",
        })),
    });
    assert.equal(rcCheck, 0);
    assert.equal(beforeRunCalled, false);
    assert.ok(!outText.includes("discover"), outText);
  });
});

void test("B2a F1, F2/X3, X4 through main: released check untouched and --available inserts before --", async () => {
  await withTemp((dir, assets, assetsMap) => {
    const cli = join(ENGINE_ROOT, "src/cli.ts");
    const unpinnedAssets = join(dir, "assets-unpinned.yaml");
    writeFileSync(unpinnedAssets, UNPINNED_ASSETS_YAML, "utf8");
    const { binDir, logFile } = makePythonShim(dir);
    const releasedEnv = isoEnv(dir, unpinnedAssets, {
      T3CODE_THREAD_ID: "t-f1-1",
      _AO_RELEASED: "1",
      AO_ENGINE: undefined,
    });

    const cache = discoveryCachePath({ harness: "t3", env: releasedEnv });
    const pairsFile = join(dir, "pairs.txt");
    writeFileSync(pairsFile, "claude:claude-opus-5-5\n", "utf8");
    const rPairs = spawnSync(process.execPath, [cli, "check", "--available", `@${pairsFile}`], {
      cwd: dir,
      encoding: "utf8",
      env: releasedEnv,
    });
    assert.ok(!rPairs.stderr.includes("skipped saving discovery cache"), rPairs.stderr);
    assert.equal(existsSync(cache), false);

    const capsFile = join(dir, "cap.json");
    writeFileSync(
      capsFile,
      JSON.stringify({
        providers: [
          { providerInstanceId: "claude", canRunChildTask: true, models: ["claude-opus-5-5"] },
        ],
      }),
      "utf8",
    );
    const rCap = spawnSync(process.execPath, [cli, "check", "--available", `@${capsFile}`], {
      cwd: dir,
      encoding: "utf8",
      env: releasedEnv,
    });
    assert.equal(existsSync(cache), false, `cache written by check: ${rCap.stdout} ${rCap.stderr}`);

    const rBogus = spawnSync(
      process.execPath,
      [cli, "check", "--available", `@${capsFile}`, "--bogus"],
      { cwd: dir, encoding: "utf8", env: releasedEnv },
    );
    assert.equal(rBogus.status, 2);
    assert.equal(existsSync(cache), false);

    // F2 / X3: fresh cache + launch --no-probe -- <spec> inserts --available BEFORE --
    writeDiscoveryCache(
      cache,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        assets: assetsMap,
        providers: [
          { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
          { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
        ],
      }),
    );
    const spec = join(dir, "a.launch.yaml");
    writeFileSync(spec, "role: implementer\ncomplexity: low\nrisk: low\ntask: test\n", "utf8");
    const shimHybridEnv = isoEnv(dir, assets, {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      T3CODE_THREAD_ID: "t-f1-1",
      AO_ENGINE: "hybrid",
      _AO_RELEASED: undefined,
    });
    const rLaunch = spawnSync(process.execPath, [cli, "launch", "--no-probe", "--", spec], {
      cwd: dir,
      encoding: "utf8",
      env: shimHybridEnv,
    });
    assert.equal(rLaunch.status, 0, `stdout=${rLaunch.stdout} stderr=${rLaunch.stderr}`);
    const launchArgs = JSON.parse(readFileSync(logFile, "utf8")) as string[];
    assert.deepEqual(launchArgs, ["launch", "--no-probe", "--available", `@${cache}`, "--", spec]);
  });
});

void test("X1 & X2 through cli.ts and native.ts: invalid cache segment passes through; injection and holds fire end-to-end", async () => {
  await withTemp(async (dir, assets, assetsMap) => {
    const cli = join(ENGINE_ROOT, "src/cli.ts");
    const native = join(ENGINE_ROOT, "src/native.ts");
    const { binDir, logFile } = makePythonShim(dir);
    const baseShim = {
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      AO_ENGINE: "hybrid",
      _AO_RELEASED: undefined,
      T3CODE_THREAD_ID: undefined,
      T3_ENVIRONMENT_ID: undefined,
      AGENT_ORCHESTRATION_HARNESS: undefined,
    };

    // X1: invalid harness / environmentId / --harness segment must not throw; passes through to Python
    for (const [label, extra, args] of [
      [
        "space in AGENT_ORCHESTRATION_HARNESS",
        { AGENT_ORCHESTRATION_HARNESS: "my harness" },
        ["escalate", "--ref", "item-1"],
      ],
      [
        "colon in T3_ENVIRONMENT_ID",
        { T3CODE_THREAD_ID: "t-x1", T3_ENVIRONMENT_ID: "env:1" },
        ["escalate", "--ref", "item-1"],
      ],
      ["slash in --harness", {}, ["--harness", "a/b", "escalate", "--ref", "item-1"]],
    ] as const) {
      rmSync(logFile, { force: true });
      const r = spawnSync(process.execPath, [cli, ...args], {
        cwd: dir,
        encoding: "utf8",
        env: isoEnv(dir, assets, { ...baseShim, ...extra }),
      });
      assert.equal(r.status, 0, `${label}: stdout=${r.stdout} stderr=${r.stderr}`);
      assert.deepEqual(JSON.parse(readFileSync(logFile, "utf8")), [...args], label);
    }

    // X1b: invalid segment with full @caps.json on select, probe, and launch spec available: "@caps.json"
    const capsFile = join(dir, "x1b-caps.json");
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
    const atSpec = join(dir, "at-spec.launch.yaml");
    writeFileSync(atSpec, `available: "@${capsFile}"\n`, "utf8");
    for (const [label, extra, prefix] of [
      ["space harness", { AGENT_ORCHESTRATION_HARNESS: "my harness" }, []],
      ["colon envId", { T3CODE_THREAD_ID: "t-x1b", T3_ENVIRONMENT_ID: "env:1" }, []],
      ["slash --harness", {}, ["--harness", "a/b"]],
    ] as const) {
      for (const cmdArgs of [
        [
          ...prefix,
          "select",
          "--complexity",
          "low",
          "--risk",
          "low",
          "--available",
          `@${capsFile}`,
        ],
        [...prefix, "probe", "--available", `@${capsFile}`],
        [...prefix, "launch", atSpec],
      ]) {
        rmSync(logFile, { force: true });
        const r = spawnSync(process.execPath, [cli, ...cmdArgs], {
          cwd: dir,
          encoding: "utf8",
          env: isoEnv(dir, assets, { ...baseShim, ...extra }),
        });
        assert.equal(r.status, 0, `X1b ${label} ${cmdArgs[0]}: stderr=${r.stderr}`);
        assert.deepEqual(JSON.parse(readFileSync(logFile, "utf8")), cmdArgs, `X1b ${label}`);
      }
    }

    // X2: end-to-end injection and holds via cli.ts and native.ts (kills M8, M9, M10, M11)
    const t3Env = isoEnv(dir, assets, { ...baseShim, T3CODE_THREAD_ID: "t-x2" });
    const cache = discoveryCachePath({ harness: "t3", env: t3Env });
    writeDiscoveryCache(
      cache,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        assets: assetsMap,
        providers: [
          { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
          { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
        ],
      }),
    );

    for (const [label, entry] of [
      ["cli.ts", cli],
      ["native.ts", native],
    ] as const) {
      rmSync(logFile, { force: true });
      const rInj = spawnSync(process.execPath, [entry, "escalate", "--ref", "item-1"], {
        cwd: dir,
        encoding: "utf8",
        env: t3Env,
      });
      assert.equal(rInj.status, 0, `${label} inject: ${rInj.stderr}`);
      assert.deepEqual(
        JSON.parse(readFileSync(logFile, "utf8")),
        ["escalate", "--ref", "item-1", "--available", `@${cache}`],
        `${label} inject argv`,
      );

      rmSync(logFile, { force: true });
      const rHold = spawnSync(
        process.execPath,
        [entry, "escalate", "--ref", "item-1", "--available", "claude:claude-opus-5-5"],
        { cwd: dir, encoding: "utf8", env: { ...t3Env, AO_ENGINE: "ts" } },
      );
      assert.equal(rHold.status, 1, `${label} hold: stdout=${rHold.stdout} stderr=${rHold.stderr}`);
      assert.ok(rHold.stdout.includes("codex"), rHold.stdout);
      assert.equal(existsSync(logFile), false, `${label} hold must not run Python`);
    }

    let loadCalled = false;
    const rcHold = await runPorted(["board"], {
      native: false,
      node: true,
      env: { ...t3Env, AO_ENGINE: "ts" },
      cwd: dir,
      beforeRun: () => ({ status: "exit", code: 1 }),
      load: () => {
        loadCalled = true;
        return Promise.resolve(() => ({ status: "handled", exitCode: 0, stdout: "", stderr: "" }));
      },
    });
    assert.equal(rcHold, 1);
    assert.equal(loadCalled, false);
  });
});
