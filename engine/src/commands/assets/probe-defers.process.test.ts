import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { fastTierDefaults } from "./probe-fast-tier.ts";
import { runLiveProbeCommand } from "./probe-live.ts";
import { runProbeCapabilities } from "./probe.ts";

const ORCH = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T12:00:00Z";
const EMPTY_ASSETS = "version: 1\nproviders:\n";

function sandbox(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "ao-probe-defers-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseEnv(home: string, extra?: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {
    HOME: home,
    CODEX_HOME: join(home, ".codex"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    TZ: "UTC",
    LC_ALL: "C",
    AO_LEDGER_CACHE: "0",
  };
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function runPython(
  args: readonly string[],
  cwd: string,
  env: Record<string, string>,
): { exitCode: number; stdout: string; stderr: string } {
  const result = spawnSync("python3", [ORCH, "probe", ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
  return {
    exitCode: result.status ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else if (!entry.name.includes(".lock")) out[rel] = readFileSync(full, "utf8");
    }
  };
  walk(root, "");
  return out;
}

void test("fastTierDefaults matches Codex TOML and Claude JSON rules", (t) => {
  const check = (backend: "codex" | "claude", content: string) => {
    const dir = sandbox(t);
    const file = join(dir, backend === "codex" ? "config.toml" : "settings.json");
    writeFileSync(file, content, "utf8");
    const env =
      backend === "codex"
        ? { ...baseEnv(dir), CODEX_HOME: dir }
        : { ...baseEnv(dir), CLAUDE_CONFIG_DIR: dir };
    return fastTierDefaults(new Map(), { catalog: new Map(), cwd: dir, env }).length > 0;
  };
  const cases: readonly [string, "codex" | "claude", string, boolean][] = [
    ["c-casefold.toml", "codex", 'service_tier="ſtandard"', false],
    ["c-strip.toml", "codex", 'service_tier="\u0085auto\u0085"', false],
    ["c-bom-tier.toml", "codex", 'service_tier="\uFEFFdefault"', true],
    ["c-blank.toml", "codex", 'service_tier="\u0085"', false],
    ["c-empty.toml", "codex", "", false],
    ["c-model.toml", "codex", 'model = "gpt-5"\n', false],
    ["c-default.toml", "codex", 'service_tier = "default"\n', false],
    ["c-standard.toml", "codex", "service_tier = 'standard'\n", false],
    ["c-auto.toml", "codex", 'service_tier = "Auto" # comment\n', false],
    ["c-other-profile.toml", "codex", '[profiles.fast]\nservice_tier = "fast"\n', false],
    [
      "c-profile-default.toml",
      "codex",
      'profile = "work"\nservice_tier = "fast"\n[profiles.work]\nservice_tier = "default"\n',
      false,
    ],
    ["c-fast.toml", "codex", 'service_tier = "fast"\n', true],
    [
      "c-profile-fast.toml",
      "codex",
      'profile = "work"\n[profiles.work]\nservice_tier = "priority"\n',
      true,
    ],
    [
      "c-profile-single-quote.toml",
      "codex",
      "profile = 'work'\n[profiles.'work']\nservice_tier = 'fast'\n",
      true,
    ],
    [
      "c-profile-spaced-header.toml",
      "codex",
      'profile = "work"\n[ profiles.work ]\nservice_tier = "fast"\n',
      true,
    ],
    ["c-multiline-array.toml", "codex", 'items = [\n  [1],\n]\nservice_tier = "fast"\n', true],
    [
      "c-quoted-key.toml",
      "codex",
      '"profile" = "work"\n[profiles.work]\nservice_tier = "fast"\n',
      true,
    ],
    ["c-escaped-key.toml", "codex", '"service\\u005ftier" = "fast"\n', true],
    ["c-multiline.toml", "codex", 'note = """hello"""\n', false],
    ["c-dotted.toml", "codex", 'profiles.work.service_tier = "default"\n', false],
    ["j-empty.json", "claude", "{}", false],
    ["j-false.json", "claude", '{"fastMode": false}', false],
    ["j-other.json", "claude", '{"theme": "dark"}', false],
    ["j-invalid.json", "claude", "{not json", false],
    ["j-nan.json", "claude", '{"x": NaN, "fastMode": true}', true],
    ["j-fast.json", "claude", '{"fastMode": true}', true],
  ];
  for (const [name, backend, content, expected] of cases) {
    assert.equal(check(backend, content), expected, name);
  }
  const emptyDir = sandbox(t);
  assert.deepEqual(
    fastTierDefaults(new Map(), { catalog: new Map(), cwd: emptyDir, env: baseEnv(emptyDir) }),
    [],
  );
});

void test("probe --capabilities handles non-fast config.toml and settings.json with Python parity", (t) => {
  const configs: readonly [string, string | Buffer, string][] = [
    [".codex/config.toml", Buffer.from([0xff]), "invalid UTF-8"],
    [".claude/settings.json", Buffer.from([0xff]), "invalid Claude UTF-8"],
    [".claude/settings.json", Buffer.from('{"fastMode":false}', "utf16le"), "UTF16 standard"],
    [".claude/settings.json", '{"fastMode":true}junk', "invalid Claude JSON"],
    [".codex/config.toml", 'prompt = """hi"""\n', "codex multiline TOML"],
    [".codex/config.toml", 'model = "gpt-5"\n', "codex model only"],
    [".codex/config.toml", 'service_tier = "default"\n', "codex default tier"],
    [".codex/config.toml", '[profiles.fast]\nservice_tier = "fast"\n', "unselected fast profile"],
    [".claude/settings.json", '{"fastMode": false}\n', "claude fastMode false"],
    [".claude/settings.json", '{"theme": "dark"}\n', "claude unrelated settings"],
  ];
  const args = ["--capabilities", "--assets", "assets.yaml", "--now", NOW];
  for (const [rel, content, label] of configs) {
    const pyDir = sandbox(t);
    const tsDir = sandbox(t);
    for (const d of [pyDir, tsDir]) {
      writeFileSync(join(d, "assets.yaml"), EMPTY_ASSETS, { mode: 0o600 });
      const target = join(d, rel);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, content, "utf8");
    }
    const py = runPython(args, pyDir, baseEnv(pyDir));
    const ts = runProbeCapabilities(args, { cwd: tsDir, env: baseEnv(tsDir), home: tsDir });
    assert.equal(ts.status, "handled", label);
    assert.equal(ts.exitCode, py.exitCode, label);
    assert.equal(ts.stdout, py.stdout, label);
    assert.equal(ts.stderr, py.stderr, label);
    assert.deepEqual(snapshotTree(tsDir), snapshotTree(pyDir), label);
  }
});

void test("probe --capabilities handles active fast-tier with Python parity", (t) => {
  const nativeCases: readonly [string, string, string][] = [
    [".codex/config.toml", 'service_tier = "fast"\n', "codex fast tier"],
    [
      ".codex/config.toml",
      'profile = "fast"\n[profiles.fast]\nservice_tier = "fast"\n',
      "codex selected fast profile",
    ],
    [
      ".codex/config.toml",
      "profile = 'work'\n[profiles.'work']\nservice_tier = 'fast'\n",
      "R1: codex single-quoted profile header",
    ],
    [
      ".codex/config.toml",
      'profile = "work"\n[ profiles.work ]\nservice_tier = "fast"\n',
      "R1: codex spaced profile header",
    ],
    [
      ".codex/config.toml",
      'items = [\n  [1],\n]\nservice_tier = "fast"\n',
      "R3: codex multiline array before fast tier",
    ],
    [
      ".codex/config.toml",
      '"profile" = "work"\n[profiles.work]\nservice_tier = "fast"\n',
      "R4: codex quoted profile key",
    ],
    [".codex/config.toml", '"service\\u005ftier" = "fast"\n', "R4: codex escaped service_tier key"],
    [
      ".codex/config.toml",
      'profile = "work"\n["\\u0070rofiles".work]\nservice_tier = \'fast\'\n',
      "R6: codex unicode-escaped profiles header",
    ],
    [
      ".codex/config.toml",
      'profile = "work"\nprofiles = { work = { "service\\u005ftier" = \'fast\' } }\n',
      "R6: codex inline profiles table with escaped service_tier",
    ],
    [".claude/settings.json", '{"fastMode": true}\n', "claude fastMode true"],
    [".claude/settings.json", '{"x": NaN, "fastMode": true}\n', "R5: claude NaN with fastMode"],
    [".claude/settings.json", '\uFEFF{"fastMode": true}\n', "R5: claude UTF-8 BOM with fastMode"],
  ];
  const args = ["--capabilities", "--assets", "assets.yaml", "--now", NOW];
  for (const [rel, content, label] of nativeCases) {
    const pyDir = sandbox(t);
    const tsDir = sandbox(t);
    for (const d of [pyDir, tsDir]) {
      writeFileSync(join(d, "assets.yaml"), EMPTY_ASSETS, { mode: 0o600 });
      const target = join(d, rel);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, content, "utf8");
    }
    const py = runPython(args, pyDir, baseEnv(pyDir));
    const ts = runProbeCapabilities(args, { cwd: tsDir, env: baseEnv(tsDir), home: tsDir });
    assert.equal(ts.status, "handled", label);
    assert.equal(ts.exitCode, py.exitCode, label);
    assert.equal(ts.stdout.replaceAll(tsDir, "<D>"), py.stdout.replaceAll(pyDir, "<D>"), label);
    assert.equal(ts.stderr, py.stderr, label);
    assert.deepEqual(snapshotTree(tsDir), snapshotTree(pyDir), label);
  }
});

void test("R2/R5: handles catalog.local.yaml quirks and UTF-16 settings.json matching Python", (t) => {
  const args = ["--capabilities", "--assets", "assets.yaml", "--now", NOW];

  // R2: catalog.local.yaml overrides quirks.codex.standard_service_tiers
  const r2PyDir = sandbox(t);
  const r2TsDir = sandbox(t);
  for (const d of [r2PyDir, r2TsDir]) {
    writeFileSync(join(d, "assets.yaml"), EMPTY_ASSETS, { mode: 0o600 });
    writeFileSync(
      join(d, "catalog.local.yaml"),
      "quirks:\n  codex:\n    standard_service_tiers: [default]\n",
      "utf8",
    );
    mkdirSync(join(d, ".codex"));
    writeFileSync(join(d, ".codex/config.toml"), 'service_tier = "auto"\n', "utf8");
  }
  const r2Py = runPython(args, r2PyDir, baseEnv(r2PyDir));
  assert.equal(r2Py.exitCode, 0, r2Py.stderr);
  assert.equal(r2Py.stdout.includes("service_tier to default"), true, r2Py.stdout);
  const r2Ts = runProbeCapabilities(args, { cwd: r2TsDir, env: baseEnv(r2TsDir), home: r2TsDir });
  assert.equal(r2Ts.status, "handled", "R2: catalog.local.yaml quirks matches Python");
  assert.equal(r2Ts.exitCode, r2Py.exitCode);
  assert.equal(r2Ts.stdout.replaceAll(r2TsDir, "<D>"), r2Py.stdout.replaceAll(r2PyDir, "<D>"));
  assert.deepEqual(snapshotTree(r2TsDir), snapshotTree(r2PyDir));

  // R5: UTF-16 LE settings.json with fastMode: true
  const r5PyDir = sandbox(t);
  const r5TsDir = sandbox(t);
  const utf16 = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from('{"fastMode": true}\n', "utf16le"),
  ]);
  for (const d of [r5PyDir, r5TsDir]) {
    writeFileSync(join(d, "assets.yaml"), EMPTY_ASSETS, { mode: 0o600 });
    mkdirSync(join(d, ".claude"));
    writeFileSync(join(d, ".claude/settings.json"), utf16);
  }
  const r5Py = runPython(args, r5PyDir, baseEnv(r5PyDir));
  assert.equal(r5Py.exitCode, 0, r5Py.stderr);
  assert.equal(r5Py.stdout.includes("fastMode to false"), true, r5Py.stdout);
  const r5Ts = runProbeCapabilities(args, { cwd: r5TsDir, env: baseEnv(r5TsDir), home: r5TsDir });
  assert.equal(r5Ts.status, "handled", "R5: UTF-16 settings.json matches Python");
  assert.equal(r5Ts.exitCode, r5Py.exitCode);
  assert.equal(r5Ts.stdout.replaceAll(r5TsDir, "<D>"), r5Py.stdout.replaceAll(r5PyDir, "<D>"));
  assert.deepEqual(snapshotTree(r5TsDir), snapshotTree(r5PyDir));
});

void test("R6: handles escaped TOML profiles/service_tier and literal \\\\ paths matching Python", (t) => {
  const args = ["--capabilities", "--assets", "assets.yaml", "--now", NOW];
  const r6Cases: readonly [string, string][] = [
    [
      'profile = "work"\n["\\u0070rofiles".work]\nservice_tier = \'fast\'\n',
      "R6: unicode-escaped profiles header",
    ],
    [
      'profile = "work"\nprofiles = { work = { "service\\u005ftier" = \'fast\' } }\n',
      "R6: inline profiles table with escaped service_tier",
    ],
  ];
  for (const [content, label] of r6Cases) {
    const pyDir = sandbox(t);
    const tsDir = sandbox(t);
    for (const d of [pyDir, tsDir]) {
      writeFileSync(join(d, "assets.yaml"), EMPTY_ASSETS, { mode: 0o600 });
      mkdirSync(join(d, ".codex"));
      writeFileSync(join(d, ".codex/config.toml"), content, "utf8");
    }
    const py = runPython(args, pyDir, baseEnv(pyDir));
    assert.equal(py.exitCode, 0, `${label}: ${py.stderr}`);
    assert.equal(py.stdout.includes("service_tier to default"), true, `${label}: ${py.stdout}`);
    const ts = runProbeCapabilities(args, { cwd: tsDir, env: baseEnv(tsDir), home: tsDir });
    assert.equal(ts.status, "handled", label);
    assert.equal(ts.exitCode, py.exitCode, label);
    assert.equal(ts.stdout.replaceAll(tsDir, "<D>"), py.stdout.replaceAll(pyDir, "<D>"), label);
    assert.deepEqual(snapshotTree(tsDir), snapshotTree(pyDir), label);
  }

  // Literal doubled backslash before "u" (e.g. Windows path) is not a unicode escape.
  const winDir = sandbox(t);
  writeFileSync(join(winDir, "assets.yaml"), EMPTY_ASSETS, { mode: 0o600 });
  mkdirSync(join(winDir, ".codex"));
  writeFileSync(
    join(winDir, ".codex/config.toml"),
    '[projects."C:\\\\Users\\\\unit"]\ntrust_level = "trusted"\n',
    "utf8",
  );
  const pyWin = runPython(args, winDir, baseEnv(winDir));
  const tsWin = runProbeCapabilities(args, { cwd: winDir, env: baseEnv(winDir), home: winDir });
  assert.equal(tsWin.status, "handled", "literal \\\\u path should stay native");
  assert.equal(tsWin.exitCode, pyWin.exitCode);
  assert.equal(tsWin.stdout, pyWin.stdout);
  assert.equal(tsWin.stderr, pyWin.stderr);
});

void test("runLiveProbeCommand handles non-fast config.toml and settings.json with Python parity", (t) => {
  const pyDir = sandbox(t);
  const tsDir = sandbox(t);
  const yaml = [
    "version: 1",
    "updated: 2026-12-24T00:00:00+00:00",
    "providers:",
    "  - id: exotic",
    "    probe:",
    "      kind: future-api",
    "",
  ].join("\n");
  for (const d of [pyDir, tsDir]) {
    writeFileSync(join(d, "assets.yaml"), yaml, { mode: 0o600 });
    mkdirSync(join(d, ".codex"));
    writeFileSync(join(d, ".codex/config.toml"), 'service_tier = "default"\n', "utf8");
    mkdirSync(join(d, ".claude"));
    writeFileSync(join(d, ".claude/settings.json"), '{"fastMode": false}\n', "utf8");
  }
  const py = runPython(
    ["--assets", join(pyDir, "assets.yaml"), "--now", NOW],
    pyDir,
    baseEnv(pyDir),
  );
  const ts = runLiveProbeCommand(["--assets", join(tsDir, "assets.yaml"), "--now", NOW], {
    env: baseEnv(tsDir),
    home: tsDir,
    hasAgy: () => false,
  });
  assert.equal(ts.status, "handled");
  assert.equal(ts.exitCode, py.exitCode);
  assert.equal(ts.stdout, py.stdout);
  assert.equal(ts.stderr, py.stderr);
  assert.deepEqual(snapshotTree(tsDir), snapshotTree(pyDir));
});

void test("runLiveProbeCommand scopes untargeted codex harness probes to codex providers", (t) => {
  const pyDir = sandbox(t);
  const tsDir = sandbox(t);
  const yaml = [
    "version: 1",
    "updated: 2026-12-24T00:00:00+00:00",
    "providers:",
    "  - id: exotic",
    "    probe:",
    "      kind: future-api",
    "  - id: codex",
    "    probe:",
    "      kind: codex",
    "",
  ].join("\n");
  for (const d of [pyDir, tsDir]) {
    writeFileSync(join(d, "assets.yaml"), yaml, { mode: 0o600 });
  }
  const envPatch = { CODEX_THREAD_ID: "codex-thread-1", T3CODE_THREAD_ID: undefined };
  const py = runPython(
    ["--assets", join(pyDir, "assets.yaml"), "--now", NOW],
    pyDir,
    baseEnv(pyDir, envPatch),
  );
  const ts = runLiveProbeCommand(["--assets", join(tsDir, "assets.yaml"), "--now", NOW], {
    env: baseEnv(tsDir, envPatch),
    home: tsDir,
    hasAgy: () => false,
  });
  assert.equal(ts.status, "handled");
  assert.equal(ts.exitCode, py.exitCode);
  assert.equal(ts.stdout.replaceAll(tsDir, "<TMP>"), py.stdout.replaceAll(pyDir, "<TMP>"));
  assert.equal(ts.stderr, py.stderr);
  assert.equal(ts.stdout.includes("exotic"), false);
  assert.equal(ts.stdout.includes("codex: unverified (no sessions dir"), true);
});

void test("runLiveProbeCommand allows untargeted probe.codex_home with non-fast config.toml", (t) => {
  const dir = sandbox(t);
  const custom = join(dir, "custom-codex");
  mkdirSync(custom);
  writeFileSync(join(custom, "config.toml"), 'service_tier = "default"\n', "utf8");
  const yaml = [
    "version: 1",
    "updated: 2026-12-24T00:00:00+00:00",
    "providers:",
    "  - id: codex",
    "    probe:",
    "      kind: codex",
    `      codex_home: ${custom}`,
    "",
  ].join("\n");
  writeFileSync(join(dir, "assets.yaml"), yaml, { mode: 0o600 });
  const args = ["--assets", join(dir, "assets.yaml"), "--now", NOW];
  const handled = runLiveProbeCommand(args, {
    env: baseEnv(dir),
    home: dir,
    hasAgy: () => false,
    samplers: { codex: () => ({ ok: false, error: "unverified (stub)" }) },
  });
  assert.equal(handled.status, "handled");
  assert.equal(handled.stdout.includes("codex: unverified (stub)"), true);

  const pyDir = sandbox(t);
  const tsDir = sandbox(t);
  for (const d of [pyDir, tsDir]) {
    const dCustom = join(d, "custom-codex");
    mkdirSync(dCustom);
    writeFileSync(join(dCustom, "config.toml"), 'service_tier = "fast"\n', "utf8");
    writeFileSync(
      join(d, "assets.yaml"),
      [
        "version: 1",
        "updated: 2026-12-24T00:00:00+00:00",
        "providers:",
        "  - id: codex",
        "    probe:",
        "      kind: codex",
        `      codex_home: ${dCustom}`,
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
  }
  const pyFast = runPython(
    ["--assets", join(pyDir, "assets.yaml"), "--now", NOW, "--provider", "none"],
    pyDir,
    baseEnv(pyDir),
  );
  const tsFast = runLiveProbeCommand(
    ["--assets", join(tsDir, "assets.yaml"), "--now", NOW, "--provider", "none"],
    { env: baseEnv(tsDir), home: tsDir, hasAgy: () => false },
  );
  assert.equal(tsFast.status, "handled");
  assert.equal(tsFast.exitCode, pyFast.exitCode);
  assert.equal(tsFast.stdout.replaceAll(tsDir, "<D>"), pyFast.stdout.replaceAll(pyDir, "<D>"));
  assert.equal(tsFast.stderr.replaceAll(tsDir, "<D>"), pyFast.stderr.replaceAll(pyDir, "<D>"));
  assert.equal(
    readFileSync(join(tsDir, "assets.yaml"), "utf8").replaceAll(tsDir, "<D>"),
    readFileSync(join(pyDir, "assets.yaml"), "utf8").replaceAll(pyDir, "<D>"),
  );
});

void test("fastTierDefaults skips opening nonregular and oversized settings", (t) => {
  const root = sandbox(t);
  const path = join(root, "config.toml");
  const env = { ...baseEnv(root), CODEX_HOME: root };
  writeFileSync(path, "#".repeat(1 << 20));
  assert.deepEqual(fastTierDefaults(new Map(), { catalog: new Map(), cwd: root, env }), []);
  writeFileSync(path, "#".repeat((1 << 20) + 1));
  assert.throws(() => fastTierDefaults(new Map(), { catalog: new Map(), cwd: root, env }), {
    message: "tier settings file needs Python",
  });
  symlinkSync("/dev/null", join(root, "devnull.toml"));
  const devDir = sandbox(t);
  symlinkSync("/dev/null", join(devDir, "config.toml"));
  assert.throws(
    () =>
      fastTierDefaults(new Map(), {
        catalog: new Map(),
        cwd: devDir,
        env: { ...baseEnv(devDir), CODEX_HOME: devDir },
      }),
    { message: "tier settings file needs Python" },
  );
});

void test("configured defaults match the frozen oracle without changing any file or mtime", (t) => {
  const fast = 'service_tier="priority"\n';
  const inputs = [
    fast,
    "service_tier='standard'",
    "service_tier='future'",
    "service-tier='fast'",
    'profile="a"\nprofiles.a.service_tier="""fa\\\r\n st"""',
    'profile="a"\nprofiles={a.service_tier="\\u0066ast"}',
    'profile="a"\n[profiles]\na={service_tier="fast"}',
    'profile="a"\n' + fast + "profiles.a.service_tier=[]",
    'profile="b"\n' + fast + '[[profiles.b]]\nservice_tier="auto"',
    fast + "x=[0o7,0xF_F,1e2,2024-02-29 12:34:56Z,\n# note\n]",
    fast + "x=1\nx=2",
    fast + "[x]\n[x]",
    "\uFEFF" + fast,
    Buffer.from([0xff]),
    "absent",
    "directory",
    "denied",
    "link",
    "huge",
  ];
  const setup = (): string => {
    const root = sandbox(t);
    for (const [i, input] of inputs.entries()) {
      const path = join(root, String(i), "config.toml");
      mkdirSync(dirname(path));
      if (input === "absent") continue;
      if (input === "directory") mkdirSync(path);
      else if (input === "link") symlinkSync("../0/config.toml", path);
      else if (input === "denied") {
        writeFileSync(path, fast);
        chmodSync(path, 0);
      } else writeFileSync(path, input === "huge" ? fast + "#".repeat(1 << 20) : input);
    }
    return root;
  };
  const snapshot = (root: string) =>
    ["", ...readdirSync(root, { recursive: true, encoding: "utf8" })].sort().map((name) => {
      const path = join(root, name);
      const info = lstatSync(path, { bigint: true });
      return [
        name,
        info.mtimeNs,
        info.mode,
        info.isFile() && (info.mode & 0o400n) !== 0n ? readFileSync(path) : null,
      ];
    });
  const py = setup();
  const before = snapshot(py);
  const oracle = spawnSync(
    "python3",
    [
      "-c",
      [
        "import json, os, sys, orch_core, orch_usage_tiers",
        "out = []",
        "for i in range(int(sys.argv[1])):",
        "  os.environ['CODEX_HOME'] = os.path.abspath(str(i))",
        "  out.append([[p,f,s,t] for p,_,f,s,t in orch_usage_tiers._fast_provider_defaults(orch_core, {}, {})])",
        "print(json.dumps(out))",
      ].join("\n"),
      String(inputs.length),
    ],
    {
      cwd: py,
      encoding: "utf8",
      env: { ...baseEnv(py), PYTHONPATH: dirname(ORCH), PYTHONDONTWRITEBYTECODE: "1" },
    },
  );
  assert.equal(oracle.status, 0, oracle.stderr);
  assert.deepEqual(snapshot(py), before);
  const expected = JSON.parse(oracle.stdout) as string[][][];
  assert.equal(expected[0]?.[0]?.[3], "priority");
  const root = setup();
  const initial = snapshot(root);
  for (const [i, input] of inputs.entries()) {
    const env = { ...baseEnv(root), CODEX_HOME: join(root, String(i)) };
    const read = () =>
      fastTierDefaults(new Map(), { catalog: new Map(), cwd: root, env }).map(
        ({ provider, field, standard, tier }) => [provider, field, standard, tier],
      );
    if (input === "huge") assert.throws(read, { message: "tier settings file needs Python" });
    else assert.deepEqual(read(), expected[i], String(i));
  }
  assert.deepEqual(snapshot(root), initial);
});
