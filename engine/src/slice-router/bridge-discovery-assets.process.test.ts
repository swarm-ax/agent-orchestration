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

import { CLI_ENTRY, runCliInProcess } from "../../tooling/in-process-cli.ts";
import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { buildDiscoveryCache, discoveryCachePath, writeDiscoveryCache } from "../host/discovery.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CLI = CLI_ENTRY;
const NATIVE = join(REPO_ROOT, "engine/src/native.ts");
const PY_ORCH = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");
const SHIM = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch");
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

const NO_SIBLING_ASSETS = `version: 1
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

const SELECT_BASE = ["--complexity", "standard", "--risk", "low"] as const;
const SELECT_AVAIL = ["--available", "claude:claude-opus-5-5", ...SELECT_BASE] as const;

type Fx = {
  dir: string;
  sib: string;
  noSib: string;
  badList: string;
  badDir: string;
  badUtf8: string;
  binDir: string;
  logFile: string;
};

async function withFixtures(fn: (fx: Fx) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ao-bridge-1993-"));
  try {
    const sib = join(dir, "sibling.yaml");
    const noSib = join(dir, "no-sibling.yaml");
    const badList = join(dir, "bad-list.yaml");
    const badDir = join(dir, "bad-dir");
    const badUtf8 = join(dir, "bad-utf8.yaml");
    writeFileSync(sib, SIBLING_ASSETS, "utf8");
    writeFileSync(noSib, NO_SIBLING_ASSETS, "utf8");
    writeFileSync(badList, "- not-a-mapping\n", "utf8");
    mkdirSync(badDir);
    writeFileSync(badUtf8, Buffer.from([0xff, 0xfe, 0x00]));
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
fs.writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(idx >= 0 ? args.slice(idx + 1) : args));
process.stdout.write("shim-ok\\n");
`,
      "utf8",
    );
    chmodSync(shim, 0o755);
    await fn({ dir, sib, noSib, badList, badDir, badUtf8, binDir, logFile });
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
    T3CODE_THREAD_ID: "t-1993",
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

async function assertMatchesPython(
  entry: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  label: string,
) {
  const actual = await runEntry(entry, args, cwd, env);
  const expected = runPy(args, cwd, env);
  assert.equal(
    actual.status,
    expected.status,
    `${label}: status ${actual.status} !== ${expected.status}\nout=${actual.stdout}\nerr=${actual.stderr}\npyOut=${expected.stdout}\npyErr=${expected.stderr}`,
  );
  assert.equal(actual.stdout, expected.stdout, `${label}: stdout mismatch`);
  assert.equal(actual.stderr, expected.stderr, `${label}: stderr mismatch`);
  return actual;
}

async function assertSilentSelectDeferral(
  entry: string,
  args: readonly string[],
  fx: Fx,
  env: NodeJS.ProcessEnv,
  label: string,
) {
  rmSync(fx.logFile, { force: true });
  const r = await runEntry(entry, args, fx.dir, {
    ...env,
    PATH: `${fx.binDir}:${process.env.PATH ?? ""}`,
  });
  assert.equal(r.status, 0, `${label}: stdout=${r.stdout} stderr=${r.stderr}`);
  assert.equal(r.stderr, "", label);
  assert.equal(existsSync(fx.logFile), true, `${label}: explicit --available runs Python`);
}

void test("row 1 (F5): default has sibling, --assets X without it dispatches as on base", async () => {
  await withFixtures(async (fx) => {
    for (const engine of ENGINES) {
      const env = isoEnv(fx.dir, fx.sib, { AO_ENGINE: engine });
      for (const [eLabel, entry] of ENTRIES) {
        const res = await assertMatchesPython(
          entry,
          ["select", "--assets", fx.noSib, ...SELECT_AVAIL],
          fx.dir,
          env,
          `row1 ${engine} ${eLabel}`,
        );
        assert.equal(res.status, 0);
        assert.ok(res.stdout.includes("action: dispatch claude/claude-opus-5-5"), res.stdout);
      }
    }
    // Engine pin still comes from default assets, not --assets X
    const defPy = join(fx.dir, "def-py.yaml");
    const cmdHybridSib = join(fx.dir, "cmd-hyb-sib.yaml");
    writeFileSync(defPy, `preferences:\n  runtime:\n    engine: python\n${NO_SIBLING_ASSETS}`);
    writeFileSync(cmdHybridSib, `preferences:\n  runtime:\n    engine: hybrid\n${SIBLING_ASSETS}`);
    rmSync(fx.logFile, { force: true });
    const r = await runEntry(
      CLI,
      ["select", "--assets", cmdHybridSib, ...SELECT_AVAIL],
      fx.dir,
      isoEnv(fx.dir, defPy, { PATH: `${fx.binDir}:${process.env.PATH ?? ""}` }),
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(fx.logFile), true, "default engine: python keeps bridge off");
  });
});

void test("row 2 (F5): --assets with a sibling pool defers silently", async () => {
  await withFixtures(async (fx) => {
    for (const engine of ENGINES) {
      const env = isoEnv(fx.dir, fx.noSib, { AO_ENGINE: engine });
      for (const [eLabel, entry] of ENTRIES)
        await assertSilentSelectDeferral(
          entry,
          ["select", "--assets", fx.sib, ...SELECT_AVAIL],
          fx,
          env,
          `row2 ${engine} ${eLabel}`,
        );
    }
  });
});

void test("row 3 (F5): --assets=X form behaves identically to --assets X in both directions", async () => {
  await withFixtures(async (fx) => {
    for (const engine of ENGINES) {
      const defSib = isoEnv(fx.dir, fx.sib, { AO_ENGINE: engine });
      const defNoSib = isoEnv(fx.dir, fx.noSib, { AO_ENGINE: engine });
      for (const [eLabel, entry] of ENTRIES) {
        const ok = await assertMatchesPython(
          entry,
          ["select", `--assets=${fx.noSib}`, ...SELECT_AVAIL],
          fx.dir,
          defSib,
          `row3 dispatch ${engine} ${eLabel}`,
        );
        assert.equal(ok.status, 0);
        await assertSilentSelectDeferral(
          entry,
          ["select", `--assets=${fx.sib}`, ...SELECT_AVAIL],
          fx,
          defNoSib,
          `row3 hold ${engine} ${eLabel}`,
        );
      }
    }
  });
});

void test("row 4 (F5): --assets X and --assets=X after -- are ignored", async () => {
  await withFixtures(async (fx) => {
    const cache = discoveryCachePath({
      harness: "t3",
      env: { XDG_STATE_HOME: join(fx.dir, "state") },
    });
    writeDiscoveryCache(
      cache,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        assets: parseYaml(NO_SIBLING_ASSETS) as YamlMap,
        providers: [
          { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
          { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
        ],
      }),
    );
    for (const engine of ENGINES) {
      const defNoSib = isoEnv(fx.dir, fx.noSib, {
        AO_ENGINE: engine,
        PATH: `${fx.binDir}:${process.env.PATH ?? ""}`,
      });
      // Valid 1-positional launch after --: --assets=badList / --assets=sib is ignored, so default cache injects before --
      for (const badAfter of [`--assets=${fx.badList}`, `--assets=${fx.sib}`]) {
        rmSync(fx.logFile, { force: true });
        const r = await runEntry(CLI, ["launch", "--no-probe", "--", badAfter], fx.dir, defNoSib);
        assert.equal(r.status, 0, `row4 after -- ${engine}: ${r.stdout} ${r.stderr}`);
        assert.deepEqual(JSON.parse(readFileSync(fx.logFile, "utf8")), [
          "launch",
          "--no-probe",
          "--available",
          `@${cache}`,
          "--",
          badAfter,
        ]);
      }
      // Contrast: invalid --assets=badList BEFORE -- skips injection
      rmSync(fx.logFile, { force: true });
      const rBefore = await runEntry(
        CLI,
        ["launch", `--assets=${fx.badList}`, "--no-probe"],
        fx.dir,
        defNoSib,
      );
      assert.equal(rBefore.status, 0, rBefore.stderr);
      assert.deepEqual(JSON.parse(readFileSync(fx.logFile, "utf8")), [
        "launch",
        `--assets=${fx.badList}`,
        "--no-probe",
      ]);
      // Two tokens after -- (`-- --assets X`) is invalid argparse: never holds, Python answers
      await assertMatchesPython(
        CLI,
        ["launch", "--available", "claude:claude-opus-5-5", "--", "--assets", fx.noSib],
        fx.dir,
        isoEnv(fx.dir, fx.sib, { AO_ENGINE: engine }),
        `row4 invalid after -- ${engine}`,
      );
    }
  });
});

void test("row 5 (F6): invalid assets file under hybrid and ts returns Python answer with no note", async () => {
  await withFixtures(async (fx) => {
    // Part A: no cache -> hybrid/ts must return Python usage error (not a discover action)
    for (const engine of ENGINES) {
      for (const [bLabel, bad] of [
        ["bad-list", fx.badList],
        ["bad-dir", fx.badDir],
        ["bad-utf8", fx.badUtf8],
      ] as const) {
        const env = isoEnv(fx.dir, bad, {
          AO_ENGINE: engine,
          T3_ACP_MCP_ENDPOINT: "http://localhost",
          T3_ACP_MCP_NODE: "fixture",
        });
        for (const [eLabel, entry] of ENTRIES) {
          const r = await assertMatchesPython(
            entry,
            ["select", ...SELECT_BASE],
            fx.dir,
            env,
            `F6 no-cache ${bLabel} ${engine} ${eLabel}`,
          );
          assert.equal(r.status, 2);
          assert.ok(!r.stdout.includes("discover"), r.stdout);
          assert.ok(!r.stderr.includes("note:"), r.stderr);
        }
      }
    }

    // Part B: expired cache + AO_OFFLINE=1 -> invalid default or --assets X emits no note:
    const cache = discoveryCachePath({
      harness: "t3",
      env: { XDG_STATE_HOME: join(fx.dir, "state") },
    });
    writeDiscoveryCache(
      cache,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        now: new Date("2020-01-01T00:00:00.000Z"),
        providers: [{ id: "claude", can_run_child: true, models: ["claude-opus-5-5"] }],
      }),
    );
    for (const engine of ENGINES) {
      const badEnv = isoEnv(fx.dir, fx.badList, { AO_ENGINE: engine, AO_OFFLINE: "1" });
      const rDef = await assertMatchesPython(
        CLI,
        ["select", ...SELECT_BASE],
        fx.dir,
        badEnv,
        `F6 offline default ${engine}`,
      );
      assert.ok(!rDef.stderr.includes("note:"), rDef.stderr);

      const validEnv = isoEnv(fx.dir, fx.sib, { AO_ENGINE: engine, AO_OFFLINE: "1" });
      for (const [cLabel, args] of [
        ["--assets bad-list no-avail", ["select", "--assets", fx.badList, ...SELECT_BASE]],
        ["--assets=bad-dir no-avail", ["select", `--assets=${fx.badDir}`, ...SELECT_BASE]],
        ["--assets bad-list avail", ["select", "--assets", fx.badList, ...SELECT_AVAIL]],
        ["--assets= avail", ["select", "--assets=", ...SELECT_AVAIL]],
        ["dangling --assets", ["select", "--assets"]],
      ] as const) {
        const res = await assertMatchesPython(
          CLI,
          args,
          fx.dir,
          validEnv,
          `F6 ${cLabel} ${engine}`,
        );
        assert.ok(!res.stdout.includes("discover"), `${cLabel}: ${res.stdout}`);
        assert.ok(!res.stderr.includes("note:"), `${cLabel}: ${res.stderr}`);
      }
    }
  });
});

void test("rows 6-7 (#1990 F1 & F2): slice_overrides disables beforeRun and defer runs bridge once", async () => {
  await withFixtures(async (fx) => {
    const ovAssets = join(fx.dir, "ov-assets.yaml");
    writeFileSync(
      ovAssets,
      `preferences:\n  runtime:\n    engine: ts\n    slice_overrides:\n      escalate: python\n      launch: python\n${SIBLING_ASSETS}`,
    );
    const launchSpec = join(fx.dir, "ov.launch.yaml");
    writeFileSync(launchSpec, "role: implementer\ntask: test\n");
    const envF1 = isoEnv(fx.dir, ovAssets, {
      AO_ENGINE: "ts",
      PATH: `${fx.binDir}:${process.env.PATH ?? ""}`,
    });
    for (const [eLabel, entry] of ENTRIES) {
      rmSync(fx.logFile, { force: true });
      const rEsc = await runEntry(
        entry,
        [
          "escalate",
          "--assets",
          fx.sib,
          "--role",
          "implementer",
          "--ref",
          "x",
          "--current",
          "codex:gpt-6-2-sol@low",
          "--cause",
          "status",
          "--available",
          "claude:claude-opus-5-5",
        ],
        fx.dir,
        envF1,
      );
      assert.equal(rEsc.status, 0, `F1 ${eLabel} escalate: ${rEsc.stdout} ${rEsc.stderr}`);
      assert.equal(existsSync(fx.logFile), true);

      rmSync(fx.logFile, { force: true });
      const rLch = await runEntry(
        entry,
        ["launch", "--available", "claude:claude-opus-5-5", launchSpec],
        fx.dir,
        envF1,
      );
      assert.equal(rLch.status, 0, `F1 ${eLabel} launch: ${rLch.stdout} ${rLch.stderr}`);
      assert.equal(existsSync(fx.logFile), true);
    }

    const cache = discoveryCachePath({
      harness: "t3",
      env: { XDG_STATE_HOME: join(fx.dir, "state") },
    });
    writeDiscoveryCache(
      cache,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        assets: parseYaml(SIBLING_ASSETS) as YamlMap,
        now: new Date("2020-01-01T00:00:00.000Z"),
        providers: [
          { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
          { id: "claude_extra", can_run_child: true, models: ["claude-opus-5-5"] },
          { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
        ],
      }),
    );
    const envF2 = isoEnv(fx.dir, fx.sib, {
      AO_ENGINE: "ts",
      AO_OFFLINE: "1",
      PATH: `${fx.binDir}:${process.env.PATH ?? ""}`,
    });
    for (const [eLabel, entry] of ENTRIES) {
      rmSync(fx.logFile, { force: true });
      const rBoard = await runEntry(entry, ["board"], fx.dir, envF2);
      assert.equal(rBoard.status, 0, `F2 ${eLabel}: ${rBoard.stdout} ${rBoard.stderr}`);
      const notes =
        rBoard.stderr.split("using expired t3 discovery cache under AO_OFFLINE=1").length - 1;
      assert.equal(notes, 1, `F2 ${eLabel} printed offline note ${notes} times`);
      assert.deepEqual(JSON.parse(readFileSync(fx.logFile, "utf8")), [
        "board",
        "--available",
        `@${cache}`,
      ]);
    }
  });
});

void test("end-to-end through scripts/orch shim: released select reaches engine, slice_overrides rolls back, and bridge matches orch.py", async () => {
  await withFixtures((fx) => {
    const wrapper = join(fx.dir, "engine-wrapper");
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`);
    chmodSync(wrapper, 0o755);
    const runShim = (args: readonly string[], env: NodeJS.ProcessEnv) =>
      spawnSync("/bin/sh", [SHIM, ...args], { cwd: fx.dir, env, encoding: "utf8" });

    // select is in RELEASED (no AO_ENGINE -> reaches engine and holds for missing discovery cache)
    const defEnv = isoEnv(fx.dir, fx.noSib, { AO_BIN_PATH: wrapper });
    const shimDef = runShim(["select", ...SELECT_BASE], defEnv);
    assert.equal(shimDef.status, 1, shimDef.stderr);
    assert.ok(shimDef.stdout.includes("discover"), shimDef.stdout);

    // slice_overrides: {select: python} rolls select back to Python (usage error, no discover action)
    const ovAssets = join(fx.dir, "override.yaml");
    writeFileSync(
      ovAssets,
      `preferences:\n  runtime:\n    slice_overrides:\n      select: python\n${NO_SIBLING_ASSETS}`,
      "utf8",
    );
    const ovEnv = isoEnv(fx.dir, ovAssets, { AO_BIN_PATH: wrapper });
    const pyOv = runPy(["select", ...SELECT_BASE], fx.dir, ovEnv);
    const shimOv = runShim(["select", ...SELECT_BASE], ovEnv);
    assert.deepEqual(
      [shimOv.status, shimOv.stdout, shimOv.stderr],
      [pyOv.status, pyOv.stdout, pyOv.stderr],
    );
    assert.ok(!shimOv.stdout.includes("discover"), shimOv.stdout);

    // hybrid through shim: fresh cache injection matches orch.py --available @cache
    const hybNoSib = isoEnv(fx.dir, fx.noSib, { AO_BIN_PATH: wrapper, AO_ENGINE: "hybrid" });
    const cache = discoveryCachePath({ harness: "t3", env: hybNoSib });
    writeDiscoveryCache(
      cache,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        assets: parseYaml(NO_SIBLING_ASSETS) as YamlMap,
        providers: [
          { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
          { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
        ],
      }),
    );
    const shimCache = runShim(["select", ...SELECT_BASE], hybNoSib);
    const pyCache = runPy(["select", "--available", `@${cache}`, ...SELECT_BASE], fx.dir, hybNoSib);
    assert.equal(shimCache.status, pyCache.status, shimCache.stderr);
    assert.equal(shimCache.stdout, pyCache.stdout);

    // hybrid through shim: F5 dispatch with default sibling + --assets noSib matches orch.py
    rmSync(cache, { force: true });
    const hybSib = isoEnv(fx.dir, fx.sib, { AO_BIN_PATH: wrapper, AO_ENGINE: "hybrid" });
    const f5Args = ["select", "--assets", fx.noSib, ...SELECT_AVAIL];
    const shimF5 = runShim(f5Args, hybSib);
    const pyF5 = runPy(f5Args, fx.dir, hybSib);
    assert.deepEqual(
      [shimF5.status, shimF5.stdout, shimF5.stderr],
      [pyF5.status, pyF5.stdout, pyF5.stderr],
    );
  });
});
