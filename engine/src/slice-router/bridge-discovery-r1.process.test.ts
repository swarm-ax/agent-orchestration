import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const CUSTOM_ASSETS = `version: 1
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
const ESC_VALID = [
  "escalate",
  "--role",
  "implementer",
  "--ref",
  "item-1",
  "--current",
  "claude:claude-opus-5-5@low",
  "--cause",
  "status",
  ...AV,
] as const;

type Fx = { dir: string; sib: string; custom: string; spec: string };

async function withFixtures(fn: (fx: Fx) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "ao-bridge-r1-"));
  try {
    const sib = join(dir, "sibling.yaml");
    const customDir = join(dir, "my assets");
    mkdirSync(customDir, { recursive: true });
    const custom = join(customDir, "it's $1.yaml");
    const spec = join(dir, "task.launch.yaml");
    writeFileSync(sib, SIBLING_ASSETS, "utf8");
    writeFileSync(custom, CUSTOM_ASSETS, "utf8");
    writeFileSync(spec, "role: implementer\ncomplexity: standard\nrisk: low\ntask: test\n", "utf8");
    await fn({ dir, sib, custom, spec });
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
    T3CODE_THREAD_ID: "t-r1",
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
): Promise<void> {
  const actual = await runEntry(entry, args, cwd, env);
  const expected = runPy(args, cwd, env);
  assert.equal(
    actual.status,
    expected.status,
    `${label}: status ${actual.status} !== ${expected.status}\nout=${actual.stdout}\nerr=${actual.stderr}\npyOut=${expected.stdout}\npyErr=${expected.stderr}`,
  );
  assert.equal(actual.stdout, expected.stdout, `${label}: stdout mismatch`);
  assert.equal(actual.stderr, expected.stderr, `${label}: stderr mismatch`);
}

function extractDiscoverCmd(stdout: string): string {
  const line = stdout.split("\n").find((l) => l.startsWith("action: ")) ?? "";
  const at = line.indexOf("scripts/orch discover ");
  assert.ok(at >= 0, `no scripts/orch discover command in: ${stdout}`);
  const paren = line.indexOf(")", at);
  return paren >= 0 ? line.slice(at, paren) : line.slice(at);
}

void test("F1 select: invalid args (unknown flag, missing value, invalid choice, --) defer to Python", async () => {
  await withFixtures(async (fx) => {
    const cases: readonly (readonly [string, readonly string[]])[] = [
      ["unknown flag no-avail", ["select", "--bogus"]],
      ["invalid choice no-avail", ["select", "--complexity", "nope", "--risk", "low"]],
      ["missing value no-avail", ["select", "--role"]],
      ["invalid int choice", ["select", "--coordination", "9"]],
      ["invalid int text", ["select", "--coordination", "abc"]],
      ["switch with =", ["select", "--ui=1"]],
      ["extend missing value", ["select", "--paths"]],
      ["unknown flag with inline", ["select", "--bogus", ...AV]],
      ["invalid choice with inline", ["select", "--role", "nope", ...AV]],
      ["missing value with inline", ["select", ...AV, "--risk"]],
      [
        "after -- no-avail",
        ["select", "--complexity", "standard", "--risk", "low", "--", "--bogus"],
      ],
      [
        "after -- with inline",
        ["select", ...AV, "--complexity", "standard", "--risk", "low", "--", "--assets", fx.custom],
      ],
      ["bare -- with inline", ["select", ...AV, "--"]],
    ];

    for (const engine of ENGINES) {
      const env = isoEnv(fx.dir, fx.sib, { AO_ENGINE: engine });
      for (const [label, args] of cases)
        await assertMatchesPython(CLI, args, fx.dir, env, `select ${engine} cli ${label}`);
      await assertMatchesPython(
        NATIVE,
        ["select", "--bogus"],
        fx.dir,
        env,
        `select ${engine} native`,
      );
      await assertMatchesPython(
        NATIVE,
        ["select", "--bogus", ...AV],
        fx.dir,
        env,
        `select ${engine} native av`,
      );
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
    const offlineEnv = isoEnv(fx.dir, fx.sib, { AO_ENGINE: "hybrid", AO_OFFLINE: "1" });
    await assertMatchesPython(
      CLI,
      ["select", "--bogus"],
      fx.dir,
      offlineEnv,
      "select offline bogus",
    );
    await assertMatchesPython(
      CLI,
      ["select", "--complexity", "nope", "--risk", "low"],
      fx.dir,
      offlineEnv,
      "select offline invalid choice",
    );
  });
});

void test("F1 land-check, escalate, launch: invalid args defer to Python instead of holding", async () => {
  await withFixtures(async (fx) => {
    const landBadChoice = ["land-check", "--ref", "item-1", "--risk", "nope", ...AV];
    const escBadFlag = ["escalate", "--bogus", ...ESC_VALID.slice(1)];
    const launchBadFlag = ["launch", "--bogus", ...AV, fx.spec];
    const cases: readonly (readonly [string, readonly string[]])[] = [
      ["land-check invalid choice", landBadChoice],
      [
        "land-check unknown flag",
        ["land-check", "--bogus", "--ref", "item-1", "--risk", "low", ...AV],
      ],
      ["land-check missing value", ["land-check", "--ref", "item-1", "--risk", ...AV]],
      ["land-check missing required", ["land-check", "--ref", "item-1", ...AV]],
      [
        "land-check mutex clash",
        [
          "land-check",
          "--ref",
          "item-1",
          "--risk",
          "low",
          "--adapter",
          "github",
          "--forge-state",
          fx.spec,
          ...AV,
        ],
      ],
      [
        "land-check after --",
        ["land-check", "--ref", "item-1", "--risk", "low", ...AV, "--", "--bogus"],
      ],
      ["escalate unknown flag", escBadFlag],
      ["escalate missing value", ["escalate", "--role", ...ESC_VALID.slice(3)]],
      [
        "escalate invalid choice",
        [
          "escalate",
          "--role",
          "implementer",
          "--ref",
          "item-1",
          "--current",
          "claude:claude-opus-5-5@low",
          "--cause",
          "nope",
          ...AV,
        ],
      ],
      ["escalate invalid int", [...ESC_VALID, "--findings", "abc"]],
      ["escalate missing required", ["escalate", "--ref", "item-1", ...AV]],
      ["escalate after --", [...ESC_VALID, "--", "--bogus"]],
      ["launch unknown flag", launchBadFlag],
      ["launch missing value", ["launch", ...AV, "--harness"]],
      ["launch invalid choice", ["launch", "--phase", "nope", ...AV, fx.spec]],
      ["launch mutex clash", ["launch", "--print-brief", "--check-brief", fx.spec, ...AV]],
      ["launch extra positional", ["launch", ...AV, fx.spec, "extra.yaml"]],
      ["launch after -- two tokens", ["launch", ...AV, "--", "--assets", fx.custom]],
    ];

    for (const engine of ENGINES) {
      const env = isoEnv(fx.dir, fx.sib, { AO_ENGINE: engine });
      for (const [label, args] of cases)
        await assertMatchesPython(CLI, args, fx.dir, env, `${engine} cli ${label}`);
      await assertMatchesPython(NATIVE, landBadChoice, fx.dir, env, `${engine} native land-check`);
      await assertMatchesPython(NATIVE, escBadFlag, fx.dir, env, `${engine} native escalate`);
      await assertMatchesPython(NATIVE, launchBadFlag, fx.dir, env, `${engine} native launch`);
    }
  });
});

void test("F2: hold action with --assets X carries shell-quoted --assets X and running it unblocks the command", async () => {
  await withFixtures(async (fx) => {
    const wrapper = join(fx.dir, "engine-wrapper");
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, "utf8");
    chmodSync(wrapper, 0o755);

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
    const dropFile = join(fx.dir, "drop.json");
    writeFileSync(
      dropFile,
      JSON.stringify({
        providers: [
          { providerInstanceId: "claude", canRunChildTask: true, models: ["claude-opus-5-5"] },
        ],
      }),
      "utf8",
    );

    const expectedQuoted = `'${fx.custom.replaceAll("'", `'"'"'`)}'`;
    const runDiscoverFromAction = (stdout: string, file: string, env: NodeJS.ProcessEnv) => {
      const rawCmd = extractDiscoverCmd(stdout);
      assert.ok(
        rawCmd.includes(`--assets ${expectedQuoted}`),
        `missing shell-quoted --assets in: ${rawCmd}`,
      );
      assert.ok(rawCmd.startsWith("scripts/orch discover --hook "));
      const cmd = rawCmd.replace("scripts/orch", `"/bin/sh" "${SHIM}"`);
      const input = JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "mcp_server_orchestrator_capabilities",
        tool_response: readFileSync(file, "utf8"),
      });
      const res = spawnSync("/bin/sh", ["-c", cmd], { cwd: fx.dir, env, input, encoding: "utf8" });
      assert.equal(res.stdout + res.stderr, "");
      assert.equal(
        res.status,
        0,
        `action cmd failed: ${cmd}\nout=${res.stdout}\nerr=${res.stderr}`,
      );
    };

    for (const engine of ENGINES) {
      for (const [eLabel, entry] of ENTRIES) {
        const stateDir = join(fx.dir, `state-${engine}-${eLabel}`);
        const env = isoEnv(fx.dir, fx.sib, {
          AO_ENGINE: engine,
          AO_BIN_PATH: wrapper,
          XDG_STATE_HOME: stateDir,
        });
        const selectArgs =
          eLabel === "native.ts"
            ? ["select", `--assets=${fx.custom}`, "--complexity", "standard", "--risk", "low"]
            : ["select", "--assets", fx.custom, "--complexity", "standard", "--risk", "low"];

        const held = await runEntry(entry, selectArgs, fx.dir, env);
        assert.equal(held.status, 1, `${engine} ${eLabel}: ${held.stdout} ${held.stderr}`);
        runDiscoverFromAction(held.stdout, capsFile, env);

        const unblocked = await runEntry(entry, selectArgs, fx.dir, env);
        const cache = discoveryCachePath({ harness: "t3", env });
        const expected = runPy(
          [
            "select",
            "--assets",
            fx.custom,
            "--available",
            `@${cache}`,
            "--complexity",
            "standard",
            "--risk",
            "low",
          ],
          fx.dir,
          env,
        );
        assert.equal(
          unblocked.status,
          0,
          `${engine} ${eLabel} unblocked: ${unblocked.stdout} ${unblocked.stderr}`,
        );
        assert.equal(unblocked.stdout, expected.stdout);

        const regAdv = await runEntry(
          entry,
          [
            "select",
            "--assets",
            fx.custom,
            "--available",
            `@${dropFile}`,
            "--complexity",
            "standard",
            "--risk",
            "low",
          ],
          fx.dir,
          env,
        );
        const dropPy = runPy(
          [
            "select",
            "--assets",
            fx.custom,
            "--available",
            `@${dropFile}`,
            "--complexity",
            "standard",
            "--risk",
            "low",
          ],
          fx.dir,
          env,
        );
        assert.equal(regAdv.status, dropPy.status, `${engine} ${eLabel} reg: ${regAdv.stdout}`);
        assert.equal(regAdv.stdout, dropPy.stdout);
        assert.equal(regAdv.stderr, dropPy.stderr);
        const discHeld = await runEntry(
          entry,
          ["discover", "--from", dropFile, "--assets", fx.custom],
          fx.dir,
          env,
        );
        assert.equal(discHeld.status, 1, `${engine} ${eLabel} discover reg: ${discHeld.stdout}`);
        assert.ok(discHeld.stdout.includes("--replace"), discHeld.stdout);
        const discRep = await runEntry(
          entry,
          ["discover", "--from", dropFile, "--replace", "--assets", fx.custom],
          fx.dir,
          env,
        );
        assert.equal(discRep.status, 0, `${engine} ${eLabel} discover replace: ${discRep.stdout}`);
        const afterReplace = await runEntry(entry, selectArgs, fx.dir, env);
        assert.equal(
          afterReplace.status,
          0,
          `${engine} ${eLabel} after replace: ${afterReplace.stdout} ${afterReplace.stderr}`,
        );
      }
    }
  });
});
