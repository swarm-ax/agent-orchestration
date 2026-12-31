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

import { testCliEntry } from "../../tooling/test-cli-entry.ts";
import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { buildDiscoveryCache, discoveryCachePath, writeDiscoveryCache } from "../host/discovery.ts";
import { runPorted } from "./wire.ts";

const ENGINE_ROOT = resolve(import.meta.dirname, "../..");
const CLI = testCliEntry();
const NATIVE = join(ENGINE_ROOT, "src/native.ts");

const SIBLING_ASSETS = `providers:
  - id: claude
    type: subscription
    status: ok
    probe: { kind: claude }
    models: [claude-opus-5-5]
  - id: claude_extra
    type: subscription
    status: ok
    probe: { kind: claude }
    models: [claude-opus-5-5]
  - id: codex
    type: subscription
    status: ok
    probe: { kind: codex }
    models: [gpt-6-2-sol]
harnesses:
  t3:
    providers:
      claude: [claude-opus-5-5]
      claude_extra: [claude-opus-5-5]
      codex: [gpt-6-2-sol]
`;

function withTemp(fn: (dir: string, assets: string, binDir: string, logFile: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "ao-x13-"));
  try {
    const assets = join(dir, "assets.yaml");
    writeFileSync(assets, SIBLING_ASSETS, "utf8");
    const binDir = join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const logFile = join(dir, "py-called.txt");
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
    fn(dir, assets, binDir, logFile);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function isoEnv(
  dir: string,
  assets: string,
  binDir: string,
  extra: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {
    ...process.env,
    T3_ACP_MCP_ENDPOINT: undefined,
    T3_ACP_MCP_NODE: undefined,
    T3_ACP_MCP_CALL: undefined,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    HOME: dir,
    XDG_STATE_HOME: join(dir, "state"),
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_CACHE_HOME: join(dir, "cache"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_ENGINE: "hybrid",
    _AO_RELEASED: undefined,
    T3CODE_THREAD_ID: undefined,
    T3_ENVIRONMENT_ID: undefined,
    AGENT_ORCHESTRATION_HARNESS: undefined,
    ...extra,
  };
  for (const [k, v] of Object.entries(out)) {
    if (v === undefined) delete out[k];
  }
  return out;
}

void test("X13 & X15(a)(b)(c): invalid harness/env still admits partial lists (inline, @txt, @caps, spec) via cli.ts and native.ts", () => {
  withTemp((dir, assets, binDir, logFile) => {
    const partialTxt = join(dir, "partial.txt");
    writeFileSync(partialTxt, "claude:claude-opus-5-5\n", "utf8");
    const partialCaps = join(dir, "partial-caps.json");
    writeFileSync(
      partialCaps,
      JSON.stringify({
        providers: [
          { providerInstanceId: "claude", canRunChildTask: true, models: ["claude-opus-5-5"] },
        ],
      }),
      "utf8",
    );
    const partialSpec = join(dir, "partial.launch.yaml");
    writeFileSync(partialSpec, "available: claude:claude-opus-5-5\n", "utf8");
    const badHarnessSpec = join(dir, "bad-h.launch.yaml");
    writeFileSync(badHarnessSpec, 'harness: "a b"\navailable: claude:claude-opus-5-5\n', "utf8");

    const assertAdmitted = (
      entry: string,
      args: readonly string[],
      extra: Record<string, string | undefined>,
      label: string,
    ) => {
      rmSync(logFile, { force: true });
      const r = spawnSync(process.execPath, [entry, ...args], {
        cwd: dir,
        encoding: "utf8",
        env: isoEnv(dir, assets, binDir, extra),
      });
      assert.equal(r.status, 0, `${label}: stdout=${r.stdout} stderr=${r.stderr}`);
      if (args.includes("select")) assert.equal(r.stderr, "", label);
      else assert.ok(r.stderr.startsWith("note:"), `${label}: ${r.stderr}`);
      assert.equal(existsSync(logFile), true, `${label}: explicit --available runs Python`);
    };

    const escArgs =
      "escalate --role implementer --ref item-1 --current claude:claude-opus-5-5@low --cause status".split(
        " ",
      );
    const selArgs = "select --complexity standard --risk low --available".split(" ");
    const lcArgs = "land-check --ref item-1 --risk low --available claude:claude-opus-5-5".split(
      " ",
    );
    // (a) invalid harness/env + inline, @txt, or partial spec on select, launch, escalate, land-check
    for (const [eLabel, entry] of [
      ["cli.ts", CLI],
      ["native.ts", NATIVE],
    ] as const) {
      for (const [vLabel, extra, prefix] of [
        ["space harness", { AGENT_ORCHESTRATION_HARNESS: "my harness" }, []],
        ["colon envId", { T3CODE_THREAD_ID: "t-a", T3_ENVIRONMENT_ID: "env:1" }, []],
        ["slash --harness", {}, ["--harness", "a/b"]],
      ] as const) {
        assertAdmitted(
          entry,
          [...prefix, ...selArgs, "claude:claude-opus-5-5"],
          extra,
          `${eLabel} ${vLabel} select inline`,
        );
        assertAdmitted(
          entry,
          [...prefix, ...escArgs, "--available", `@${partialTxt}`],
          extra,
          `${eLabel} ${vLabel} escalate @txt`,
        );
        assertAdmitted(
          entry,
          [...prefix, ...lcArgs],
          extra,
          `${eLabel} ${vLabel} land-check inline`,
        );
        assertAdmitted(
          entry,
          [...prefix, "launch", partialSpec],
          extra,
          `${eLabel} ${vLabel} launch partial spec`,
        );
      }

      // (b) valid session + launch --harness "a b" or spec harness "a b" + partial list
      assertAdmitted(
        entry,
        ["launch", "--harness", "a b", "--available", "claude:claude-opus-5-5", partialSpec],
        { T3CODE_THREAD_ID: "t-b" },
        `${eLabel} launch --harness "a b"`,
      );
      assertAdmitted(
        entry,
        ["launch", badHarnessSpec],
        { T3CODE_THREAD_ID: "t-b" },
        `${eLabel} launch spec harness "a b"`,
      );

      // (c) invalid env + partial @caps.json -> HOLD through offeredPairs check
      assertAdmitted(
        entry,
        [...selArgs, `@${partialCaps}`],
        { T3CODE_THREAD_ID: "t-c", T3_ENVIRONMENT_ID: "env:1" },
        `${eLabel} colon envId + partial @caps.json`,
      );
      assertAdmitted(
        entry,
        [...escArgs, "--available", `@${partialCaps}`],
        { AGENT_ORCHESTRATION_HARNESS: "my harness" },
        `${eLabel} space harness + partial @caps.json`,
      );
    }

    // Released commands (check, item, log, dispatch-check): untouched (no argv/output/disk change, no discover action)
    const unpinned = join(dir, "unpinned.yaml");
    writeFileSync(unpinned, SIBLING_ASSETS, "utf8");
    const relEnv = isoEnv(dir, unpinned, binDir, {
      AO_ENGINE: undefined,
      _AO_RELEASED: "1",
      T3CODE_THREAD_ID: "t-rel",
    });
    const relCache = join(dir, "state/agent-orchestration/discovery/t3.json");
    for (const [eLabel, entry] of [
      ["cli.ts", CLI],
      ["native.ts", NATIVE],
    ] as const) {
      for (const args of [
        ["check", "--available", `@${partialCaps}`],
        ["item", "missing.md", "a"],
        ["log", "--event", "select"],
        ["dispatch-check"],
      ]) {
        const r = spawnSync(process.execPath, [entry, ...args], {
          cwd: dir,
          encoding: "utf8",
          env: relEnv,
        });
        assert.ok(!r.stdout.includes("discover"), `${eLabel} ${args[0]}: ${r.stdout}`);
        // `check` may explain a skipped save in a `note:`; it never names a discover action.
        const other = r.stderr.split("\n").filter((l) => !l.startsWith("note: skipped saving"));
        assert.ok(!other.join("\n").includes("discover"), `${eLabel} ${args[0]}: ${r.stderr}`);
        assert.equal(existsSync(relCache), false, `${eLabel} ${args[0]} must not write cache`);
      }
    }

    // X6: preferences.runtime.slice_overrides.<cmd>: python disables bridge injection
    const overrideAssets = join(dir, "override.yaml");
    writeFileSync(
      overrideAssets,
      `preferences:\n  runtime:\n    engine: hybrid\n    slice_overrides:\n      escalate: python\n${SIBLING_ASSETS}`,
      "utf8",
    );
    writeDiscoveryCache(
      relCache,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        assets: parseYaml(SIBLING_ASSETS) as YamlMap,
        providers: [
          { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
          { id: "claude_extra", can_run_child: true, models: ["claude-opus-5-5"] },
          { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
        ],
      }),
    );
    rmSync(logFile, { force: true });
    const rOv = spawnSync(process.execPath, [CLI, "escalate", "--ref", "item-1"], {
      cwd: dir,
      encoding: "utf8",
      env: isoEnv(dir, overrideAssets, binDir, { T3CODE_THREAD_ID: "t-ov", AO_ENGINE: "hybrid" }),
    });
    assert.equal(rOv.status, 0, `X6: ${rOv.stderr}`);
    assert.deepEqual(JSON.parse(readFileSync(logFile, "utf8")), ["escalate", "--ref", "item-1"]);

    // Rerun without --available (land-check / escalate with fresh cache) injects --available @<cache>
    rmSync(logFile, { force: true });
    const rLc = spawnSync(
      process.execPath,
      [CLI, "land-check", "--ref", "item-1", "--risk", "low"],
      {
        cwd: dir,
        encoding: "utf8",
        env: isoEnv(dir, overrideAssets, binDir, { T3CODE_THREAD_ID: "t-lc", AO_ENGINE: "hybrid" }),
      },
    );
    assert.equal(rLc.status, 0, `land-check: ${rLc.stderr}`);
    assert.deepEqual(JSON.parse(readFileSync(logFile, "utf8")), [
      "land-check",
      "--ref",
      "item-1",
      "--risk",
      "low",
      "--available",
      `@${relCache}`,
    ]);

    // F1: AO_ENGINE=ts + fresh t3 cache + slice_overrides.{escalate,launch}: python must disable beforeRun guard in Node and native
    const ovBothAssets = join(dir, "override-both.yaml");
    writeFileSync(
      ovBothAssets,
      `preferences:\n  runtime:\n    engine: ts\n    slice_overrides:\n      escalate: python\n      launch: python\n${SIBLING_ASSETS}`,
      "utf8",
    );
    const launchSpec = join(dir, "ov.launch.yaml");
    writeFileSync(launchSpec, "role: implementer\ntask: test\n", "utf8");
    const tsOvEnv = isoEnv(dir, ovBothAssets, binDir, {
      T3CODE_THREAD_ID: "t-f1",
      AO_ENGINE: "ts",
    });
    for (const [eLabel, entry] of [
      ["cli.ts", CLI],
      ["native.ts", NATIVE],
    ] as const) {
      rmSync(logFile, { force: true });
      const rEsc = spawnSync(
        process.execPath,
        [
          entry,
          "escalate",
          "--role",
          "implementer",
          "--ref",
          "x",
          "--current",
          "codex:gpt-6-2-sol@low",
          "--cause",
          "status",
          "--available",
          "codex:gpt-6-2-sol",
        ],
        { cwd: dir, encoding: "utf8", env: tsOvEnv },
      );
      assert.equal(
        rEsc.status,
        0,
        `F1 ${eLabel} escalate: stdout=${rEsc.stdout} stderr=${rEsc.stderr}`,
      );
      assert.equal(existsSync(logFile), true, `F1 ${eLabel} escalate must reach Python`);

      rmSync(logFile, { force: true });
      const rLch = spawnSync(
        process.execPath,
        [entry, "launch", "--available", "codex:gpt-6-2-sol", launchSpec],
        { cwd: dir, encoding: "utf8", env: tsOvEnv },
      );
      assert.equal(
        rLch.status,
        0,
        `F1 ${eLabel} launch: stdout=${rLch.stdout} stderr=${rLch.stderr}`,
      );
      assert.equal(existsSync(logFile), true, `F1 ${eLabel} launch must reach Python`);
    }

    // Force the board handler to defer after the expired-cache discovery step.
    const deferBoard = `import { registerHooks } from "node:module";
      registerHooks({ load(url, context, next) {
        if (!url.endsWith("/commands/board/read-entry.ts")) return next(url, context);
        return { format: "module", shortCircuit: true, source:
          'export * from ' + JSON.stringify(url + '?fixture') +
          '; export const runBoard = () => ({ status: "defer", reason: "fixture" });' };
      }});`;
    writeDiscoveryCache(
      relCache,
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
    rmSync(logFile, { force: true });
    const rBoard = spawnSync(process.execPath, [CLI, "board"], {
      cwd: dir,
      encoding: "utf8",
      env: isoEnv(dir, unpinned, binDir, {
        T3CODE_THREAD_ID: "t-f2",
        AO_ENGINE: "ts",
        AO_OFFLINE: "1",
        NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(deferBoard),
      }),
    });
    assert.equal(rBoard.status, 0, `F2 board: stdout=${rBoard.stdout} stderr=${rBoard.stderr}`);
    const noteMatches =
      rBoard.stderr.split("using expired t3 discovery cache under AO_OFFLINE=1").length - 1;
    assert.equal(
      noteMatches,
      1,
      `F2 board printed offline note ${noteMatches} times: ${rBoard.stderr}`,
    );
    assert.deepEqual(JSON.parse(readFileSync(logFile, "utf8")), [
      "board",
      "--available",
      `@${relCache}`,
    ]);
  });
});

void test("X1 & X2 through cli.ts and native.ts: invalid cache segment passes through; injection and holds fire end-to-end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-x12-"));
  try {
    const assetsText = `preferences:\n  runtime:\n    engine: hybrid\nproviders:\n  - id: claude\n    type: subscription\n    models: [claude-opus-5-5]\n  - id: codex\n    type: subscription\n    models: [gpt-6-2-sol]\nharnesses:\n  t3:\n    providers:\n      claude: [claude-opus-5-5]\n      codex: [gpt-6-2-sol]\n`;
    const assets = join(dir, "assets.yaml");
    writeFileSync(assets, assetsText, "utf8");
    const assetsMap = parseYaml(assetsText) as YamlMap;
    const binDir = join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const logFile = join(dir, "py-argv.json");
    const shim = join(binDir, "python3");
    writeFileSync(
      shim,
      `#!${process.execPath}\nconst fs = require("node:fs");\nconst args = process.argv.slice(2);\nconst idx = args.findIndex((a) => a === "--cli" || a.endsWith("orch.py"));\nfs.writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(idx >= 0 ? args.slice(idx + 1) : args));\nprocess.stdout.write("shim-ok\\n");\n`,
    );
    chmodSync(shim, 0o755);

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
      const r = spawnSync(process.execPath, [CLI, ...args], {
        cwd: dir,
        encoding: "utf8",
        env: isoEnv(dir, assets, binDir, extra),
      });
      assert.equal(r.status, 0, `${label}: stdout=${r.stdout} stderr=${r.stderr}`);
      assert.deepEqual(JSON.parse(readFileSync(logFile, "utf8")), [...args], label);
    }

    const capsFile = join(dir, "x1b-caps.json");
    writeFileSync(
      capsFile,
      JSON.stringify({
        providers: [
          { providerInstanceId: "claude", canRunChildTask: true, models: ["claude-opus-5-5"] },
          { providerInstanceId: "codex", canRunChildTask: true, models: ["gpt-6-2-sol"] },
        ],
      }),
    );
    const atSpec = join(dir, "at-spec.launch.yaml");
    writeFileSync(atSpec, `available: "@${capsFile}"\n`);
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
          "standard",
          "--risk",
          "low",
          "--available",
          `@${capsFile}`,
        ],
        [...prefix, "probe", "--available", `@${capsFile}`],
        [...prefix, "launch", atSpec],
      ]) {
        rmSync(logFile, { force: true });
        const r = spawnSync(process.execPath, [CLI, ...cmdArgs], {
          cwd: dir,
          encoding: "utf8",
          env: isoEnv(dir, assets, binDir, extra),
        });
        assert.equal(r.status, 0, `X1b ${label} ${cmdArgs[0]}: stderr=${r.stderr}`);
        assert.deepEqual(JSON.parse(readFileSync(logFile, "utf8")), cmdArgs, `X1b ${label}`);
      }
    }

    const t3Env = isoEnv(dir, assets, binDir, { T3CODE_THREAD_ID: "t-x2" });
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
    const x2Esc =
      "escalate --role implementer --ref item-1 --current claude:claude-opus-5-5@low --cause status".split(
        " ",
      );
    for (const [label, entry] of [
      ["cli.ts", CLI],
      ["native.ts", NATIVE],
    ] as const) {
      rmSync(logFile, { force: true });
      const rInj = spawnSync(process.execPath, [entry, ...x2Esc], {
        cwd: dir,
        encoding: "utf8",
        env: t3Env,
      });
      assert.equal(rInj.status, 0, `${label} inject: ${rInj.stderr}`);
      assert.deepEqual(
        JSON.parse(readFileSync(logFile, "utf8")),
        [...x2Esc, "--available", `@${cache}`],
        `${label} inject argv`,
      );

      rmSync(logFile, { force: true });
      const rAdv = spawnSync(
        process.execPath,
        [entry, ...x2Esc, "--available", "claude:claude-opus-5-5"],
        { cwd: dir, encoding: "utf8", env: { ...t3Env, AO_ENGINE: "ts" } },
      );
      assert.equal(rAdv.status, 0, `${label} adv: stdout=${rAdv.stdout} stderr=${rAdv.stderr}`);
      assert.ok(rAdv.stderr.startsWith("note:"), rAdv.stderr);
      assert.ok(rAdv.stderr.includes("codex"), rAdv.stderr);
      assert.equal(existsSync(logFile), true, `${label} adv must run Python`);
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
