import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { testCliEntry } from "../../tooling/test-cli-entry.ts";
import { parseYaml, type YamlMap } from "../core/yaml.ts";
import {
  buildDiscoveryCache,
  discoveryCachePath,
  readDiscoveryCache,
  writeDiscoveryCache,
} from "../host/discovery.ts";

const ENGINE_ROOT = resolve(import.meta.dirname, "../..");
const CLI = testCliEntry();
const NATIVE = join(ENGINE_ROOT, "src/native.ts");

const ASSETS_UNPINNED = `providers:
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

function makeShim(dir: string, exitCode = 0): { binDir: string; logFile: string } {
  const binDir = join(dir, `bin-${exitCode}`);
  mkdirSync(binDir, { recursive: true });
  const logFile = join(dir, `py-argv-${exitCode}.json`);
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
process.exit(${exitCode});
`,
    "utf8",
  );
  chmodSync(shim, 0o755);
  return { binDir, logFile };
}

function isoEnv(
  dir: string,
  assets: string,
  binDir: string,
  extra: Record<string, string | undefined> = {},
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
    AO_ENGINE: undefined,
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

function withTemp(fn: (dir: string, assets: string, assetsMap: YamlMap) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-b2a-slice1-"));
  try {
    const assets = join(dir, "assets.yaml");
    writeFileSync(assets, ASSETS_UNPINNED, "utf8");
    fn(dir, assets, parseYaml(ASSETS_UNPINNED) as YamlMap);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("slice 1: discover through cli.ts and native.ts answers natively even with python3 stubbed to exit 97", () => {
  withTemp((dir, assets) => {
    const { binDir, logFile } = makeShim(dir, 97);
    const caps = join(dir, "caps.json");
    writeFileSync(
      caps,
      JSON.stringify({
        providers: [
          { providerInstanceId: "claude", canRunChildTask: true, models: ["claude-opus-5-5"] },
          {
            providerInstanceId: "claude_extra",
            canRunChildTask: true,
            models: ["claude-opus-5-5"],
          },
          { providerInstanceId: "codex", canRunChildTask: true, models: ["gpt-6-2-sol"] },
        ],
      }),
      "utf8",
    );
    const env = isoEnv(dir, assets, binDir, { T3CODE_THREAD_ID: "t-disc" });
    for (const [label, entry] of [
      ["cli.ts", CLI],
      ["native.ts", NATIVE],
    ] as const) {
      rmSync(logFile, { force: true });
      const r = spawnSync(process.execPath, [entry, "discover", "--from", caps], {
        cwd: dir,
        encoding: "utf8",
        env,
      });
      assert.equal(r.status, 0, `${label}: stdout=${r.stdout} stderr=${r.stderr}`);
      assert.ok(r.stdout.includes("ok: saved t3 discovery"), `${label}: ${r.stdout}`);
      assert.equal(existsSync(logFile), false, `${label}: Python must not run`);
    }
    const cache = discoveryCachePath({ harness: "t3", env });
    assert.equal(readDiscoveryCache(cache)?.pairs.length, 3);
  });
});

void test("slice 1: released commands (check, item, log, dispatch-check) never print a discover action", () => {
  withTemp((dir, assets) => {
    const { binDir } = makeShim(dir, 0);
    const env = isoEnv(dir, assets, binDir, {
      T3CODE_THREAD_ID: "t-rel",
      AO_HARNESS_DISCOVERY_FILE: undefined,
      AO_DISCOVERY_FILE: undefined,
      CLAUDE_CONFIG_DIR: undefined,
      _AO_RELEASED: "1",
    });
    for (const [label, entry] of [
      ["cli.ts", CLI],
      ["native.ts", NATIVE],
    ] as const) {
      const check = () =>
        spawnSync(process.execPath, [entry, "check"], {
          cwd: dir,
          encoding: "utf8",
          env: { ...env, XDG_STATE_HOME: join(dir, label + "-state") },
        });
      const first = check();
      const repeat = check();
      assert.equal(first.status, 0, first.stderr);
      assert.equal(repeat.status, 0, repeat.stderr);
      assert.equal(first.stdout, repeat.stdout);
      assert.ok(!first.stdout.includes("discover"));
      const note = first.stderr
        .split("\n")
        .find((line) => line.startsWith("note: set AO_HARNESS_DISCOVERY_FILE "));
      assert.ok(note !== undefined && note.endsWith(" discover --hook"));
      assert.ok(!repeat.stderr.includes("discover"));
      assert.equal(first.stderr.replace(note + "\n", ""), repeat.stderr);
      for (const args of [
        ["item", "missing.md", "a"],
        ["log", "--event", "select"],
        ["dispatch-check"],
      ]) {
        const r = spawnSync(process.execPath, [entry, ...args], {
          cwd: dir,
          encoding: "utf8",
          env,
        });
        assert.ok(!r.stdout.includes("discover"), `${label} ${args[0]} stdout=${r.stdout}`);
        assert.ok(!r.stderr.includes("discover"), `${label} ${args[0]} stderr=${r.stderr}`);
      }
    }
  });
});

void test("slice 1: select guard, -- terminator, #1965 unrunnable sibling fallback, and 99-case invalid-segment matrix", () => {
  withTemp((dir, assets, assetsMap) => {
    const { binDir, logFile } = makeShim(dir, 0);
    const t3TsEnv = isoEnv(dir, assets, binDir, {
      T3CODE_THREAD_ID: "t-sel",
      AO_ENGINE: "ts",
    });
    const cache = discoveryCachePath({ harness: "t3", env: t3TsEnv });
    writeDiscoveryCache(
      cache,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        assets: assetsMap,
        providers: [
          { id: "claude", can_run_child: true, models: ["claude-opus-5-5"] },
          { id: "claude_extra", can_run_child: true, models: ["claude-opus-5-5"] },
          { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
        ],
      }),
    );

    // Partial inline select reaches Python silently via cli.ts and native.ts
    for (const [label, entry] of [
      ["cli.ts", CLI],
      ["native.ts", NATIVE],
    ] as const) {
      rmSync(logFile, { force: true });
      const rAdv = spawnSync(
        process.execPath,
        [
          entry,
          "select",
          "--complexity",
          "standard",
          "--risk",
          "low",
          "--available",
          "claude:claude-opus-5-5",
        ],
        { cwd: dir, encoding: "utf8", env: t3TsEnv },
      );
      assert.equal(rAdv.status, 0, `${label}: stdout=${rAdv.stdout} stderr=${rAdv.stderr}`);
      assert.equal(rAdv.stderr, "", label);
      assert.equal(existsSync(logFile), true, `${label}: explicit --available reaches Python`);
    }

    // #1965: invalid harness/env + full @caps.json with canRunChildTask:false sibling reaches Python
    const fullCapsUnrunnable = join(dir, "full-unrunnable.json");
    writeFileSync(
      fullCapsUnrunnable,
      JSON.stringify({
        providers: [
          { providerInstanceId: "claude", canRunChildTask: true, models: ["claude-opus-5-5"] },
          {
            providerInstanceId: "claude_extra",
            canRunChildTask: false,
            models: ["claude-opus-5-5"],
          },
          { providerInstanceId: "codex", canRunChildTask: true, models: ["gpt-6-2-sol"] },
        ],
      }),
      "utf8",
    );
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

    for (const [label, extra] of [
      ["space harness", { AGENT_ORCHESTRATION_HARNESS: "my harness", AO_ENGINE: "ts" }],
      ["colon envId", { T3CODE_THREAD_ID: "t-1965", T3_ENVIRONMENT_ID: "env:1", AO_ENGINE: "ts" }],
    ] as const) {
      rmSync(logFile, { force: true });
      const rOk = spawnSync(
        process.execPath,
        [
          CLI,
          "select",
          "--complexity",
          "standard",
          "--risk",
          "low",
          "--available",
          `@${fullCapsUnrunnable}`,
        ],
        { cwd: dir, encoding: "utf8", env: isoEnv(dir, assets, binDir, extra) },
      );
      assert.equal(rOk.status, 0, `#1965 ${label} full: stdout=${rOk.stdout} stderr=${rOk.stderr}`);
      assert.equal(existsSync(logFile), true, `#1965 ${label} full must reach Python`);

      rmSync(logFile, { force: true });
      const rPart = spawnSync(
        process.execPath,
        [
          CLI,
          "select",
          "--complexity",
          "standard",
          "--risk",
          "low",
          "--available",
          `@${partialCaps}`,
        ],
        { cwd: dir, encoding: "utf8", env: isoEnv(dir, assets, binDir, extra) },
      );
      assert.equal(rPart.status, 0, `#1965 ${label} partial: stdout=${rPart.stdout}`);
      assert.equal(rPart.stderr, "", `#1965 ${label} partial`);
      assert.equal(existsSync(logFile), true, `#1965 ${label} partial must reach Python`);
    }

    // The real orch.py exits 2 for extra select arguments after `--`.
    rmSync(logFile, { force: true });
    const rDash = spawnSync(
      process.execPath,
      [
        CLI,
        "select",
        "--complexity",
        "standard",
        "--risk",
        "low",
        "--",
        "--available",
        "claude:claude-opus-5-5",
      ],
      { cwd: dir, encoding: "utf8", env: t3TsEnv },
    );
    assert.equal(rDash.status, 2, `select --: stdout=${rDash.stdout} stderr=${rDash.stderr}`);
    assert.equal(existsSync(logFile), false);

    // 99-case matrix: 3 invalid values x hybrid/ts/released x 11 commands
    const modes = [
      ["hybrid", { AO_ENGINE: "hybrid" }],
      ["ts", { AO_ENGINE: "ts" }],
      ["released", { _AO_RELEASED: "1" }],
    ] as const;
    const invalids = [
      ["space harness", { AGENT_ORCHESTRATION_HARNESS: "my harness" }, []],
      ["colon envId", { T3CODE_THREAD_ID: "t-m", T3_ENVIRONMENT_ID: "env:1" }, []],
      ["slash --harness", {}, ["--harness", "a/b"]],
    ] as const;
    const cmds = [
      "select",
      "launch",
      "escalate",
      "defer",
      "exhaust",
      "rebalance",
      "land-check",
      "followups",
      "probe",
      "pause",
      "board",
    ] as const;
    let count = 0;
    for (const [mLabel, mEnv] of modes) {
      for (const [iLabel, iEnv, prefix] of invalids) {
        for (const cmd of cmds) {
          const args =
            cmd === "select"
              ? [
                  ...prefix,
                  "select",
                  "--complexity",
                  "standard",
                  "--risk",
                  "low",
                  "--available",
                  `@${fullCapsUnrunnable}`,
                ]
              : [...prefix, cmd, "--ref", "item-1"];
          const r = spawnSync(process.execPath, [CLI, ...args], {
            cwd: dir,
            encoding: "utf8",
            env: isoEnv(dir, assets, binDir, { ...mEnv, ...iEnv }),
          });
          if (mLabel === "ts" && cmd === "launch" && prefix.length === 0) {
            // Answered natively: the real orch.py refuses a launch without SPEC with these bytes.
            assert.deepEqual(
              [r.status, r.stdout, r.stderr],
              [1, "action: pass SPEC to launch or use launch --check-brief FILE\n", ""],
              `99-matrix ${mLabel}/${iLabel}/${cmd}`,
            );
          } else {
            assert.ok(
              r.status === 0 || (mLabel === "ts" && cmd !== "select" && r.status === 2),
              `99-matrix ${mLabel}/${iLabel}/${cmd}: status=${r.status} stderr=${r.stderr}`,
            );
          }
          assert.ok(
            !r.stderr.includes("Error:") && !r.stderr.includes("invalid discovery "),
            `99-matrix ${mLabel}/${iLabel}/${cmd}: ${r.stderr}`,
          );
          count++;
        }
      }
    }
    assert.equal(count, 99);
  });
});

void test("check never creates discovery markers in cwd without an absolute state root", () => {
  withTemp((dir, assets) => {
    const { binDir } = makeShim(dir, 0);
    for (const roots of [
      { HOME: "", XDG_STATE_HOME: undefined },
      { HOME: "   ", XDG_STATE_HOME: "   " },
      { HOME: undefined, XDG_STATE_HOME: "relative/dir" },
      { HOME: "relative/home", XDG_STATE_HOME: undefined },
    ]) {
      for (const mode of [{ _AO_RELEASED: "1" }, { AO_ENGINE: "ts" }]) {
        const cwd = mkdtempSync(join(dir, "empty-"));
        const env = isoEnv(dir, assets, binDir, {
          ...roots,
          ...mode,
          T3CODE_THREAD_ID: "fixture",
          AO_DISCOVERY_FILE: join(dir, "missing.json"),
          AO_HARNESS_DISCOVERY_FILE: undefined,
          CLAUDE_CONFIG_DIR: undefined,
        });
        const result = spawnSync(process.execPath, [NATIVE, "check"], {
          cwd,
          encoding: "utf8",
          env,
        });
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(readdirSync(cwd), []);
        assert.ok(!result.stderr.includes("discover"), result.stderr);
      }
    }
  });
});

void test("select only reports hook rejections on admitted engine routes", () => {
  withTemp((dir, assets, assetsMap) => {
    const { binDir } = makeShim(dir);
    const env = isoEnv(dir, assets, binDir, {
      AO_ENGINE: "ts",
      AO_OFFLINE: "1",
      CODEX_HOME: join(dir, "codex"),
      T3CODE_THREAD_ID: "fixture",
    });
    const cache = discoveryCachePath({ harness: "t3", env });
    mkdirSync(join(cache, ".."), { recursive: true });
    writeFileSync(cache + ".hook-rejection", "payload\n");
    const call = (args: string[], runEnv = env) =>
      spawnSync(process.execPath, [CLI, "select", ...args], {
        cwd: dir,
        encoding: "utf8",
        env: runEnv,
      });
    const args = ["--complexity", "standard", "--risk", "low"];
    const note = "note: discovery hook rejected capture:";
    assert.ok(call(args).stderr.includes(note));
    const bridge = spawnSync(process.execPath, [CLI, "--harness", "t3", "select", ...args], {
      cwd: dir,
      encoding: "utf8",
      env,
    });
    assert.ok(bridge.stderr.includes(note));
    assert.ok(!call(args, { ...env, AO_ENGINE: "python" }).stderr.includes(note));
    assert.ok(!call([...args, "--bogus"]).stderr.includes(note));
    assert.ok(!call([...args, "--ui", "--available", "codex:gpt-6-2-sol"]).stderr.includes(note));
    writeFileSync(
      assets,
      ASSETS_UNPINNED + "\npreferences: {runtime: {slice_overrides: {select: python}}}\n",
    );
    assert.ok(!call(args).stderr.includes(note));

    writeFileSync(assets, ASSETS_UNPINNED);
    writeDiscoveryCache(
      cache,
      buildDiscoveryCache({
        harness: "t3",
        source: "hook",
        assets: assetsMap,
        providers: [{ id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] }],
      }),
    );
    utimesSync(cache, 0, 0);
    writeFileSync(cache + ".hook-rejection", "payload\n");
    assert.ok(!call(args).stderr.includes(note));
  });
});

for (const route of ["native", "bridge"]) {
  void test(`${route} select reports rejections unless the snapshot is fresh and admissible`, () => {
    withTemp((dir, assets) => {
      const { binDir, logFile } = makeShim(dir);
      // The process runner sets AO_OFFLINE=1, which admits expired verified snapshots.
      const env = isoEnv(dir, assets, binDir, {
        AO_ENGINE: "ts",
        AO_OFFLINE: undefined,
        T3CODE_THREAD_ID: "fixture",
      });
      const alternate = join(dir, "explicit.yaml");
      const yaml = "version: 1\nproviders: [{id: codex, status: ok}, {id: claude, status: ok}]\n";
      const cache = discoveryCachePath({ harness: "t3", env });
      const args = ["select", "--complexity", "standard", "--risk", "low", "--assets", alternate];
      const wire = new URL("../slice-router/wire-native.ts", import.meta.url);
      const invocation =
        route === "native"
          ? [
              "--input-type=module",
              "--eval",
              `import { runNativePorted } from ${JSON.stringify(wire.href)};
          process.exitCode = (await runNativePorted(${JSON.stringify(args.slice(0, -2))})) ?? 97;`,
            ]
          : [CLI, "--harness", "t3", ...args];
      writeFileSync(assets, yaml);
      for (const scenario of [
        "fresh",
        "stale",
        "expired",
        "corrupt",
        "hash mismatch",
        "allowlist",
      ]) {
        const selected =
          scenario === "hash mismatch"
            ? yaml.replace("id: claude", "id: extra")
            : scenario === "allowlist"
              ? yaml + "harnesses: {t3: {providers: {claude: [claude-opus-5-5]}}}\n"
              : yaml;
        writeFileSync(alternate, selected);
        writeDiscoveryCache(
          cache,
          buildDiscoveryCache({
            harness: "t3",
            source: "hook",
            assets: parseYaml(yaml) as YamlMap,
            providers: [{ id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] }],
            ttlSeconds: 600,
            now: new Date(
              Date.now() -
                (scenario === "stale" ? 3_600_000 : scenario === "expired" ? 700_000_000 : 0),
            ),
          }),
        );
        if (scenario === "corrupt") writeFileSync(cache, "invalid");
        utimesSync(cache, 0, 0);
        writeFileSync(cache + ".hook-rejection", "payload\n");
        rmSync(logFile, { force: true });
        const result = spawnSync(process.execPath, invocation, {
          cwd: dir,
          encoding: "utf8",
          env:
            route === "native"
              ? {
                  ...env,
                  AGENT_ORCHESTRATION_ASSETS: alternate,
                  AO_OFFLINE: scenario === "allowlist" ? "1" : undefined,
                }
              : env,
        });
        const admitted = scenario === "fresh" || scenario === "stale";
        assert.equal(
          result.status,
          admitted ? 0 : 1,
          scenario + ": " + result.stdout + result.stderr,
        );
        assert.equal(existsSync(logFile), route === "bridge" && admitted, scenario);
        assert.equal(
          result.stderr.includes("note: discovery hook rejected capture:"),
          scenario !== "fresh",
          scenario,
        );
      }
    });
  });
}
