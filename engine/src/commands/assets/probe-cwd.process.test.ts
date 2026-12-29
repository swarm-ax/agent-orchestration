import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { probeCodex } from "./entry-probe-live.ts";
import { runProbeCommand } from "./entry.ts";
import { environmentProbes } from "./probe-live-defaults.ts";

const PYTHON = "/usr/bin/python3";
const ORCH = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T12:00:00+00:00";
const FILE = "cfg/assets.yaml";
const EMPTY = "version: 1\nproviders:\n";
const HOST =
  EMPTY +
  `  - id: claude
    aliases: {other: [bramble-account]}
  - id: codex
    aliases: {t3: [local]}
followups:
  - kind: resume
    after: 2027-01-05T00:00:00+00:00
    needs: T3
`;

function fixture(t: TestContext) {
  const home = fs.mkdtempSync(
    join(
      process.env.TMPDIR?.startsWith("/var/tmp/") === true ? process.env.TMPDIR : "/var/tmp",
      "probe-cwd-",
    ),
  );
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, "work");
  const env = {
    HOME: home,
    TMPDIR: home,
    PATH: "/usr/bin:/bin",
    TZ: "UTC",
    AGENT_ORCHESTRATION_ASSETS: FILE,
    T3CODE_THREAD_ID: "fixture",
    AO_ENGINE: "python",
    _AO_HANDED_OFF: "1",
    AO_HOST_ID: "probe-test",
    CODEX_HOME: "local-codex",
  };
  return {
    cwd,
    env,
    samplers: { codex: (cfg, now, ctx) => probeCodex(cfg, now, ctx, env) },
  } satisfies NonNullable<Parameters<typeof runProbeCommand>[1]>;
}

function tree(cwd: string) {
  return fs
    .readdirSync(cwd, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const path = join(cwd, name);
      const st = fs.statSync(path);
      return [
        name,
        st.mode & 0o777,
        st.isFile() && !name.endsWith(".sqlite")
          ? fs
              .readFileSync(path, "utf8")
              .replace(pythonRegex('"idempotency_key":"[a-f0-9]{32}"'), "ID")
          : st.size > 0,
      ];
    });
}

function compare(t: TestContext, flags: string[], initial?: string, sample = false, now = NOW) {
  const options = fixture(t);
  const { cwd, env } = options;
  const args = [...flags, "--now", now];
  function setup() {
    fs.mkdirSync(cwd);
    if (initial !== undefined) {
      fs.mkdirSync(join(cwd, "cfg"));
      fs.writeFileSync(join(cwd, FILE), initial, { mode: 0o640 });
    }
    if (sample) {
      const dir = join(cwd, env.CODEX_HOME, "sessions/2026/12/25");
      fs.mkdirSync(dir, { recursive: true });
      const primary = {
        used_percent: 99,
        window_minutes: 300,
        resets_at: "2026-12-25T15:00:00+00:00",
      };
      fs.writeFileSync(
        join(dir, "rollout-one.jsonl"),
        JSON.stringify({
          timestamp: NOW,
          payload: { type: "token_count", rate_limits: { primary } },
        }) + "\n",
      );
    }
  }
  setup();
  const py = spawnSync(PYTHON, ["-B", ORCH, "probe", ...args], { cwd, env, encoding: "utf8" });
  assert.ifError(py.error);
  assert.equal(py.status, sample ? 4 : 0, py.stderr + py.stdout);
  const expected = tree(cwd);
  fs.rmSync(cwd, { recursive: true });
  setup();
  assert.deepEqual(runProbeCommand(args, options), {
    status: "handled",
    exitCode: py.status,
    stdout: py.stdout,
    stderr: py.stderr,
  });
  assert.deepEqual(tree(cwd), expected);
}

void test("init creates private assets in caller cwd", (t) => compare(t, ["--init"]));
void test("init retains existing assets and reports absent accounts", (t) =>
  compare(t, ["--init"], HOST));
void test("init seeds Codex from relative home", (t) => compare(t, ["--init"], undefined, true));
void test("scoped alias samples the configured pool", (t) =>
  compare(t, ["--provider", "local"], HOST, true));
void test("other harness alias is unknown", (t) =>
  compare(t, ["--provider", "bramble-account"], HOST));
void test("unknown pool with assets", (t) => compare(t, ["--provider", "unknown"], EMPTY));
void test("unconfigured built-in with assets", (t) => compare(t, ["--provider", "codex"], EMPTY));
void test("missing assets leave no lock or directory", (t) => compare(t, ["--provider", "codex"]));
void test("unknown provider without assets", (t) => compare(t, ["--provider", "unknown"]));

void test("discovery and unsupported live targets defer before creating any lock", (t) => {
  const options = fixture(t);
  const { cwd, env } = options;
  fs.mkdirSync(join(cwd, "cfg"), { recursive: true });
  fs.mkdirSync(join(env.HOME, ".claude"));
  fs.writeFileSync(join(cwd, FILE), HOST);
  const before = tree(env.HOME);
  for (const args of [
    ["--available", "codex:model,claude:model"],
    ["--available=antigravity:model", "--provider", "antigravity"],
    ["--provider", "claude"],
    ["--init"],
    ["--provider", "antigravity"],
  ]) {
    assert.equal(runProbeCommand(args, options).status, "defer");
    assert.deepEqual(tree(env.HOME), before);
  }
});

void test("an unsafe permanent lock defers without changing it or creating assets", (t) => {
  const options = fixture(t);
  fs.mkdirSync(join(options.cwd, "cfg"), { recursive: true });
  const lock = join(options.cwd, FILE + ".lock.sqlite");
  fs.writeFileSync(lock, "fixture");
  fs.chmodSync(lock, 0o644);
  const before = tree(options.cwd);
  assert.equal(runProbeCommand(["--init"], options).status, "defer");
  assert.deepEqual(tree(options.cwd), before);
  assert.equal(fs.readFileSync(lock, "utf8"), "fixture");
});

void test("provider-specific relative Codex home", (t) =>
  compare(
    t,
    ["--provider", "codex"],
    EMPTY + "  - id: codex\n    probe: {kind: codex, codex_home: custom}\n",
  ));

void test("provider filter still clears expired locks on other scoped pools", (t) =>
  compare(
    t,
    ["--provider", "unknown"],
    HOST.replace(
      "  - id: codex",
      "    status: exhausted\n    exhausted_until: 2026-12-20T00:00:00+00:00\n  - id: codex",
    ),
  ));

function compareOrDefer(
  t: TestContext,
  flags: string[],
  envExtra: Record<string, string | undefined>,
  setupFiles: (cwd: string) => void,
  checkPy: (py: { status: number | null; stdout: string; stderr: string }, cwd: string) => void,
) {
  const base = fixture(t);
  const env: Record<string, string | undefined> = { ...base.env, ...envExtra };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  const options = {
    cwd: base.cwd,
    env,
    samplers: { codex: (cfg, now, ctx) => probeCodex(cfg, now, ctx, env) },
  } satisfies NonNullable<Parameters<typeof runProbeCommand>[1]>;
  const { cwd } = options;
  const args = [...flags, "--now", NOW];
  const prepare = () => {
    fs.mkdirSync(cwd, { recursive: true });
    setupFiles(cwd);
  };
  prepare();
  const py = spawnSync(PYTHON, ["-B", ORCH, "probe", ...args], { cwd, env, encoding: "utf8" });
  assert.ifError(py.error);
  checkPy(py, cwd);
  const expected = tree(cwd);
  fs.rmSync(cwd, { recursive: true });
  prepare();
  const before = tree(cwd);
  const got = runProbeCommand(args, options);
  if (got.status === "defer") {
    assert.deepEqual(tree(cwd), before);
    return;
  }
  assert.deepEqual(got, {
    status: "handled",
    exitCode: py.status,
    stdout: py.stdout,
    stderr: py.stderr,
  });
  assert.deepEqual(tree(cwd), expected);
}

void test("F1: provider-specific codex_home fast-tier config.toml matches Python or defers", (t) => {
  const assets = EMPTY + "  - id: codex\n    probe: {kind: codex, codex_home: custom}\n";
  for (const flags of [["--provider", "codex"], ["--init"], ["--available=other:m"]]) {
    compareOrDefer(
      t,
      flags,
      {},
      (cwd) => {
        fs.mkdirSync(join(cwd, "cfg"), { recursive: true });
        fs.writeFileSync(join(cwd, FILE), assets, { mode: 0o640 });
        fs.mkdirSync(join(cwd, "custom"), { recursive: true });
        fs.writeFileSync(join(cwd, "custom/config.toml"), 'service_tier = "fast"\n');
      },
      (py) => {
        assert.equal(py.status, 0, py.stderr + py.stdout);
        assert.ok(py.stdout.includes("custom/config.toml service_tier to default"));
      },
    );
  }
});

void test("F2: codex harness scans unfiltered claude config_dir fast-tier settings", (t) => {
  const assets =
    EMPTY + "  - id: claude\n    probe: {kind: claude, config_dir: custom-claude}\n  - id: codex\n";
  compareOrDefer(
    t,
    ["--provider", "codex"],
    { T3CODE_THREAD_ID: undefined, CODEX_THREAD_ID: "codex-1" },
    (cwd) => {
      fs.mkdirSync(join(cwd, "cfg"), { recursive: true });
      fs.writeFileSync(join(cwd, FILE), assets, { mode: 0o640 });
      fs.mkdirSync(join(cwd, "custom-claude"), { recursive: true });
      fs.writeFileSync(join(cwd, "custom-claude/settings.json"), '{"fastMode": true}\n');
    },
    (py) => {
      assert.equal(py.status, 0, py.stderr + py.stdout);
      assert.ok(py.stdout.includes("custom-claude/settings.json fastMode to false"));
    },
  );
});

void test("F3: whitespace-padded followup timestamp stamps seen_at or defers", (t) => {
  const assets =
    EMPTY +
    '  - id: codex\nfollowups:\n  - kind: resume\n    after: " 2027-01-05T00:00:00+00:00 "\n    needs: T3\n';
  compareOrDefer(
    t,
    ["--provider", "codex"],
    {},
    (cwd) => {
      fs.mkdirSync(join(cwd, "cfg"), { recursive: true });
      fs.writeFileSync(join(cwd, FILE), assets, { mode: 0o640 });
    },
    (py, cwd) => {
      assert.equal(py.status, 0, py.stderr + py.stdout);
      assert.ok(fs.readFileSync(join(cwd, FILE), "utf8").includes("seen_at:"));
    },
  );
});

void test("F4: empty PATH does not search cwd for agy while non-empty leading colon still does", (t) => {
  const base = fixture(t);
  const env = { ...base.env, PATH: "" };
  const options = {
    cwd: base.cwd,
    env,
    samplers: { codex: (cfg, now, ctx) => probeCodex(cfg, now, ctx, env) },
  } satisfies NonNullable<Parameters<typeof runProbeCommand>[1]>;
  const { cwd } = options;
  const args = ["--init", "--now", NOW];
  const prepare = () => {
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(join(cwd, "agy"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  };
  prepare();
  const py = spawnSync(PYTHON, ["-B", ORCH, "probe", ...args], { cwd, env, encoding: "utf8" });
  assert.ifError(py.error);
  assert.equal(py.status, 0, py.stderr + py.stdout);
  const expected = tree(cwd);
  fs.rmSync(cwd, { recursive: true });
  prepare();
  assert.equal(environmentProbes({ PATH: "" }, cwd).hasAgy(), false);
  assert.equal(environmentProbes({ PATH: ":/usr/bin" }, cwd).hasAgy(), true);
  assert.deepEqual(runProbeCommand(args, options), {
    status: "handled",
    exitCode: py.status,
    stdout: py.stdout,
    stderr: py.stderr,
  });
  assert.deepEqual(tree(cwd), expected);
});

void test("F5: CLAUDE_CONFIG_DIR expansion preserves repeated slashes matching Python", (t) => {
  const base = fixture(t);
  const env = { ...base.env, CLAUDE_CONFIG_DIR: "~/missing//claude" };
  const options = {
    cwd: base.cwd,
    env,
    samplers: { codex: (cfg, now, ctx) => probeCodex(cfg, now, ctx, env) },
  } satisfies NonNullable<Parameters<typeof runProbeCommand>[1]>;
  const { cwd } = options;
  const args = ["--provider", "claude", "--now", NOW];
  const prepare = () => {
    fs.mkdirSync(join(cwd, "cfg"), { recursive: true });
    fs.writeFileSync(join(cwd, FILE), HOST, { mode: 0o640 });
  };
  prepare();
  const py = spawnSync(PYTHON, ["-B", ORCH, "probe", ...args], { cwd, env, encoding: "utf8" });
  assert.ifError(py.error);
  assert.equal(py.status, 0, py.stderr + py.stdout);
  assert.ok(py.stdout.includes("missing//claude"));
  const expected = tree(cwd);
  fs.rmSync(cwd, { recursive: true });
  prepare();
  assert.deepEqual(runProbeCommand(args, options), {
    status: "handled",
    exitCode: py.status,
    stdout: py.stdout,
    stderr: py.stderr,
  });
  assert.deepEqual(tree(cwd), expected);
});

const POOLS = HOST.split("followups:")[0] ?? "";
const DISCOVERY = "claude:claude-opus-5-5,codex:gpt-6-2-sol";
void test("available pairs scope probing while a future resume waits", (t) =>
  compare(t, ["--available", DISCOVERY], HOST));
void test("available resolves scoped aliases once across multiple offers", (t) =>
  compare(t, ["--available= LOCAL:m, codex:m2, local:m3 "], POOLS, true));
void test("available ignores aliases outside this harness and unknown providers", (t) =>
  compare(t, ["--available", "bramble-account:m,unknown:m"], POOLS));
void test("available alone does not synthesize unconfigured providers", (t) =>
  compare(t, ["--available", DISCOVERY], EMPTY));
void test("available excludes an explicit provider outside discovery", (t) =>
  compare(t, ["--available=claude:m", "--provider", "local"], POOLS));
void test("available allows an explicit unconfigured fallback", (t) =>
  compare(t, ["--available", "codex:m", "--provider=codex"], EMPTY));
void test("available with init samples a newly seeded provider", (t) =>
  compare(t, ["--available=codex:m", "--init"], undefined, true));
void test("available without init leaves missing assets unsaved", (t) =>
  compare(t, ["--available", DISCOVERY]));
void test("available limits expiry clearing even with a provider filter", (t) =>
  compare(
    t,
    ["--available=codex:m", "--provider=unknown"],
    POOLS.replaceAll(
      "    aliases:",
      "    status: exhausted\n    exhausted_until: 2026-12-20T00:00:00+00:00\n    aliases:",
    ),
  ));
for (const flags of [[], ["--full"]]) {
  void test("available reports due followups " + flags.join(" "), (t) =>
    compare(
      t,
      ["--available", DISCOVERY, ...flags],
      HOST.replace("2027-01-05", "2026-12-24").replace("needs: T3", "ref: next\n    needs: T3"),
    ),
  );
}
void test("available defers unseen followups before Python stamps them", (t) =>
  compareOrDefer(
    t,
    ["--available", DISCOVERY],
    {},
    (cwd) => {
      fs.mkdirSync(join(cwd, "cfg"));
      fs.writeFileSync(join(cwd, FILE), POOLS + "followups:\n  - kind: resume\n    needs: T3\n");
    },
    (py, cwd) => {
      assert.equal(py.status, 0, py.stderr);
      assert.ok(fs.readFileSync(join(cwd, FILE), "utf8").includes("seen_at:"));
    },
  ));

for (const offset of ["+00:00:30", "+01:00:00.5"]) {
  void test("naive resume time uses the resolved probe offset " + offset, (t) => {
    for (const second of ["01", "00"]) {
      const initial = HOST.replace(
        "2027-01-05T00:00:00+00:00",
        "2026-01-01T00:00:" + second,
      ).replace("needs: T3", "ref: next\n    needs: T3");
      compare(t, ["--available", DISCOVERY], initial, false, "2026-01-01T00:00:00" + offset);
    }
  });
}
