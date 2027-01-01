import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { dispatchSliceC } from "../../slice-router/entry.ts";
import { runProbeCommand } from "./probe.ts";

const ORCH = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const CLI = join(import.meta.dirname, "../../cli.ts");
const PYTHON = execFileSync("which", ["python3"], { encoding: "utf8" }).trim();
const SAMPLE_KEY = pythonRegex('"idempotency_key":\\s*"[a-f0-9]{32}"', "g");
const NOW = "2026-12-31T10:00:00+00:00";
const MANUAL = "version: 1\nproviders:\n  - id: manual\n";
const CODEX = "version: 1\nproviders:\n  - id: codex\n";
const CLAUDE = "version: 1\nproviders:\n  - id: claude\n";
const SESSION = `{"timestamp":"${NOW}","payload":{"type":"token_count","rate_limits":{"primary":{"used_percent":92,"window_minutes":300,"resets_at":"2026-12-31T13:00:00Z"}}}}`;

function fixture(t: TestContext, files: Record<string, string> = {}) {
  const root = fs.mkdtempSync(join(tmpdir(), "ao-probe-caller-paths-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ["work/sub", "work/acct", "home/.local/state", "tmp", "bin", "remote/sub"])
    fs.mkdirSync(join(root, dir), { recursive: true });
  fs.symlinkSync("../remote/sub", join(root, "work/jump"));
  fs.symlinkSync("sub", join(root, "work/linksub"));
  fs.symlinkSync("sub/..", join(root, "work/linkparent"));
  fs.writeFileSync(join(root, "work/file"), "regular\n", { mode: 0o600 });
  for (const [name, body] of Object.entries(files)) {
    const path = join(root, name);
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, body, { mode: 0o600 });
  }
  return {
    root,
    cwd: join(root, "work"),
    env: {
      HOME: join(root, "home"),
      TMPDIR: join(root, "tmp"),
      PATH: `${join(root, "bin")}:/usr/bin:/bin`,
      AO_ENGINE: "ts",
      AO_HOST_ID: "fixture",
      AO_LEDGER_CACHE: "0",
      AO_NATIVE: "0",
      AO_OFFLINE: "1",
      LC_ALL: "C.UTF-8",
      TZ: "UTC",
      T3CODE_THREAD_ID: "fixture",
    } as NodeJS.ProcessEnv,
  };
}
type Fixture = ReturnType<typeof fixture>;
const clean = (body: string, { root }: Fixture) => body.replaceAll(root, "<box>");

function walk(dir: string, prefix = "", out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const name = prefix === "" ? ent.name : `${prefix}/${ent.name}`;
    out.push(name);
    if (ent.isDirectory() && !ent.isSymbolicLink()) walk(join(dir, ent.name), name, out);
  }
  return out;
}

function tree(f: Fixture, ignoreCapLock = false) {
  return walk(f.root)
    .sort()
    .filter((name) => !(ignoreCapLock && name.endsWith(".yaml.lock.sqlite")))
    .map((name) => {
      const path = join(f.root, name);
      const stat = fs.lstatSync(path);
      let content = "<dir>";
      if (stat.isSymbolicLink()) content = fs.readlinkSync(path);
      else if (stat.isFile()) {
        try {
          content = name.endsWith(".sqlite")
            ? "<lock>"
            : fs.readFileSync(path, "utf8").replace(SAMPLE_KEY, '"idempotency_key": "<key>"');
        } catch {
          content = "<unreadable>";
        }
      }
      return [name, clean(content, f)];
    });
}

function markers(f: Fixture): string[] {
  const dir = join(f.root, "home/.local/state/agent-orchestration/engine-calls");
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

function native(f: Fixture, argv: string[], assets: unknown = {}) {
  return dispatchSliceC("probe", [...argv, "--now", NOW], {
    cwd: f.cwd,
    route: { nativeAvailable: false, nodeAvailable: true, env: f.env, assets },
  });
}

function oracle(f: Fixture, argv: string[], exitCode?: number) {
  const result = spawnSync(PYTHON, ["-I", "-B", ORCH, "probe", ...argv, "--now", NOW], {
    cwd: f.cwd,
    env: { ...f.env, AO_ENGINE: "python" },
    encoding: "utf8",
  });
  assert.ifError(result.error);
  if (exitCode !== undefined) assert.equal(result.status, exitCode, result.stderr + result.stdout);
  return result;
}

function cli(f: Fixture, argv: string[], allowPython: boolean) {
  const env = { ...f.env };
  if (!allowPython) env.AO_ALLOW_PYTHON = "0";
  const got = spawnSync(process.execPath, [CLI, "probe", ...argv, "--now", NOW], {
    cwd: f.cwd,
    env,
    encoding: "utf8",
  });
  assert.ifError(got.error);
  return { exitCode: got.status, stdout: got.stdout, stderr: got.stderr };
}

function compareAll(
  setup: () => Fixture,
  argv: string[],
  exitCode: number,
  options: {
    allowPythonVeto?: boolean;
    ignoreCapLock?: boolean;
    sliceCDefersCwd?: boolean;
    settle?: (f: Fixture) => void;
  } = {},
) {
  const settle = options.settle ?? (() => {});
  const ignoreCapLock = options.ignoreCapLock === true;
  const py = setup();
  const expected = oracle(py, argv, exitCode);
  settle(py);
  const ts = setup();
  const slice = native(ts, argv);
  settle(ts);
  if (options.sliceCDefersCwd === true) {
    assert.deepEqual(slice, { status: "defer", reason: "live probe cwd" });
  } else {
    assert.equal(slice.status, "handled", JSON.stringify(slice));
    assert.deepEqual(
      [slice.exitCode, clean(slice.stdout, ts), clean(slice.stderr, ts)],
      [expected.status, clean(expected.stdout, py), clean(expected.stderr, py)],
    );
    assert.deepEqual(tree(ts, ignoreCapLock), tree(py, ignoreCapLock));
  }
  const verifyCli = (f: Fixture, allowPython: boolean) => {
    const got = cli(f, argv, allowPython);
    settle(f);
    assert.deepEqual(
      [got.exitCode, clean(got.stdout, f), clean(got.stderr, f)],
      [expected.status, clean(expected.stdout, py), clean(expected.stderr, py)],
    );
    assert.deepEqual(tree(f, ignoreCapLock), tree(py, ignoreCapLock));
  };
  const cliFallback = setup();
  verifyCli(cliFallback, true);
  assert.deepEqual(markers(cliFallback), []);
  if (options.allowPythonVeto !== false) verifyCli(setup(), false);
  return { ts, slice, cliFallback };
}

function assertCleanBaseDefer(
  setup: () => Fixture,
  argv: string[],
  expectedReason: string,
  expectedPyRc: number,
  options: { settle?: (f: Fixture) => void; checkAgyAbsent?: boolean } = {},
) {
  const settle = options.settle ?? (() => {});
  const ref = setup();
  settle(ref);
  const expectedTree = tree(ref);

  const py = setup();
  const pyOut = oracle(py, argv, expectedPyRc);
  settle(py);

  const ts = setup();
  const res = native(ts, argv);
  settle(ts);
  assert.equal(res.status, "defer", JSON.stringify(res));
  assert.equal(res.reason, expectedReason);
  assert.deepEqual(tree(ts), expectedTree);
  assert.deepEqual(markers(ts), []);

  const veto = setup();
  const c0 = cli(veto, argv, false);
  settle(veto);
  assert.equal(c0.exitCode, 1, c0.stdout + c0.stderr);
  assert.equal(c0.stdout, "");
  assert.ok(c0.stderr.includes("not ported to the engine"), c0.stderr);
  assert.deepEqual(tree(veto), expectedTree);
  if (options.checkAgyAbsent === true)
    assert.equal(fs.existsSync(join(veto.cwd, "agy-calls")), false);

  const fallback = setup();
  const c1 = cli(fallback, argv, true);
  settle(fallback);
  assert.deepEqual(
    [c1.exitCode, clean(c1.stdout, fallback), clean(c1.stderr, fallback)],
    [pyOut.status, clean(pyOut.stdout, py), clean(pyOut.stderr, py)],
  );
  assert.deepEqual(markers(fallback), []);
}

const agyScript =
  '#!/bin/sh\nprintf "%s|%s\\n" "$PWD" "$HOME" >> "$PWD/agy-calls"\nprintf "{}\\n"\n';

void test("row 1 equivalence: capabilities with existing sub/../absent and ledger l.jsonl/.", (t) => {
  compareAll(
    () => fixture(t, { "work/m.yaml": MANUAL }),
    ["--capabilities", "--assets", "m.yaml", "--ledger", "sub/../absent/l.jsonl"],
    0,
    { ignoreCapLock: true },
  );
  compareAll(
    () =>
      fixture(t, {
        "work/a.yaml": CODEX,
        "work/l.jsonl": "",
        "home/.codex/sessions/2026/12/31/rollout-one.jsonl": `${SESSION}\n`,
      }),
    ["--assets", "a.yaml", "--ledger", "l.jsonl/.", "--provider", "codex"],
    3,
  );
});

void test("row 1 clean base defers: --init without adapters and nope/../ targets leave zero writes/locks/markers", (t) => {
  assertCleanBaseDefer(
    () => fixture(t),
    ["--init", "--assets", "new.yaml", "--ledger", "nope/../l.jsonl"],
    "probe path needs Python path resolution",
    0,
  );
  const withCodex = () =>
    fixture(t, {
      "work/a.yaml": CODEX,
      "home/.codex/sessions/2026/12/31/rollout-one.jsonl": `${SESSION}\n`,
    });
  for (const [args, reason, pyRc] of [
    [
      ["--assets", "a.yaml", "--ledger", "nope/../l.jsonl", "--provider", "codex"],
      "probe path needs Python path resolution",
      3,
    ],
    [["--init", "--assets", "nope/../n.yaml"], "probe path needs Python path resolution", 3],
    [
      ["--assets", "a.yaml", "--ledger", "a.yaml/l.jsonl", "--provider", "codex"],
      "split or ordered ledger",
      3,
    ],
  ] as const)
    assertCleanBaseDefer(withCodex, [...args], reason, pyRc);
  const withAgy = () => {
    const f = fixture(t, { "work/a.yaml": MANUAL, "bin/agy": agyScript });
    fs.chmodSync(join(f.root, "bin/agy"), 0o700);
    return f;
  };
  assertCleanBaseDefer(
    withAgy,
    ["--assets", "nope/../x.yaml", "--provider", "antigravity"],
    "probe path needs Python path resolution",
    0,
    { checkAgyAbsent: true },
  );
  // Untargeted --assets nope/../x.yaml with caller cwd != process.cwd() defers "live probe cwd" first.
  assert.deepEqual(native(withAgy(), ["--assets", "nope/../x.yaml"]), {
    status: "defer",
    reason: "live probe cwd",
  });
});

void test("row 1 discrepancies pinned on base: non-directory parent / trailing slash / trailing /.", (t) => {
  // Discrepancy 1a: non-capabilities callerPath strips `/.` via path.join, reading existing a.yaml instead of absent.
  const dotPy = fixture(t, { "work/a.yaml": MANUAL });
  const pyOut = oracle(dotPy, ["--assets", "a.yaml/.", "--provider", "manual"], 0);
  assert.ok(pyOut.stdout.includes("no assets file at a.yaml/."));
  const dotTs = fixture(t, { "work/a.yaml": MANUAL });
  const tsOut = native(dotTs, ["--assets", "a.yaml/.", "--provider", "manual"]);
  assert.equal(tsOut.status, "handled");
  assert.equal(tsOut.exitCode, 0);
  assert.equal(tsOut.stdout.includes("no assets file"), false);

  // Discrepancy 1b: resolveAssetsTarget throws AssetsTargetError (handler failed:) for ENOTDIR and trailing /.
  for (const [args, pyRc] of [
    [["--assets", "a.yaml/x.yaml", "--provider", "manual"], 0],
    [["--init", "--assets", "a.yaml/n.yaml"], 1],
    [["--assets", "a.yaml/", "--provider", "manual"], 0],
  ] as const) {
    const ts = fixture(t, { "work/a.yaml": MANUAL });
    const res = native(ts, [...args]);
    assert.equal(res.status, "defer");
    assert.ok(res.reason.startsWith("handler failed:"), res.reason);
    const veto = fixture(t, { "work/a.yaml": MANUAL });
    const c0 = cli(veto, [...args], false);
    assert.equal(c0.exitCode, 1);
    assert.ok(c0.stderr.includes("handler failed:"));
    const fallback = fixture(t, { "work/a.yaml": MANUAL });
    const c1 = cli(fallback, [...args], true);
    assert.equal(c1.exitCode, pyRc);
    assert.ok(c1.stderr.includes("TypeScript engine failed on probe"));
    assert.equal(markers(fallback).length, 1);
  }
});

void test("row 2 pin precedence and separate absent-HOME record", (t) => {
  // Pin precedence with temporary HOME set on CLI and in-process.
  const pinPy = fixture(t, {
    "home/.config/agent-orchestration/assets.yaml":
      "version: 1\npreferences:\n  runtime:\n    engine: python\nproviders:\n  - id: manual\n",
  });
  const pinPySlice = native(pinPy, [], { preferences: { runtime: { engine: "python" } } });
  assert.equal(pinPySlice.status, "defer");
  assert.equal(pinPySlice.reason, "runtime engine python");
  const pinPyVeto = cli(pinPy, [], false);
  assert.equal(pinPyVeto.exitCode, 1);
  assert.ok(pinPyVeto.stderr.includes("Python is unavailable in this release"));

  const slicePin = fixture(t, {
    "home/.config/agent-orchestration/assets.yaml":
      "version: 1\npreferences:\n  runtime:\n    engine: ts\n    slice_overrides:\n      probe: python\nproviders:\n  - id: manual\n",
  });
  const slicePinRes = native(slicePin, [], {
    preferences: { runtime: { engine: "ts", slice_overrides: { probe: "python" } } },
  });
  assert.equal(slicePinRes.status, "defer");
  assert.equal(slicePinRes.reason, "explicit override");
  assert.equal(cli(slicePin, [], false).exitCode, 1);

  const envPin = fixture(t, {
    "home/.config/agent-orchestration/assets.yaml":
      "version: 1\npreferences:\n  runtime:\n    engine: ts\nproviders:\n  - id: manual\n",
  });
  envPin.env.AO_ENGINE = "python";
  assert.equal(cli(envPin, [], false).exitCode, 1);
  assert.equal(cli(envPin, [], true).exitCode, 0);

  // Absent HOME tested strictly in-process (never unset HOME in a child process).
  const f = fixture(t, { "work/assets.yaml": MANUAL });
  const env = { ...f.env };
  delete env.HOME;
  env.CODEX_HOME = "../fake-codex";
  env.CLAUDE_CONFIG_DIR = "../fake-claude";
  const before = tree(f);
  const absentHome = dispatchSliceC("probe", ["--assets", "assets.yaml", "--now", NOW], {
    cwd: f.cwd,
    route: { nativeAvailable: false, nodeAvailable: true, env, assets: {} },
  });
  assert.equal(absentHome.status, "defer");
  assert.equal(absentHome.reason, "home directory unknown");
  assert.deepEqual(tree(f), before);
});

void test("rows 3 and 8 equivalence: agy homes, trailing /., symlinks, and created account dirs", (t) => {
  const cases: readonly [string, string | undefined, (f: Fixture) => string][] = [
    ["~/provider", "~/provider", (f) => `${f.env.HOME}/provider`],
    ["sub/.", "sub/.", () => "sub/."],
    [".", ".", () => "."],
    ["acct/.", "acct/.", () => "acct/."],
    ["HOME ending in /.", undefined, (f) => `${f.env.HOME}`],
    ["linkparent -> sub/..", "linkparent", () => "linkparent"],
  ];
  for (const [label, home, expectedHome] of cases) {
    const setting = home === undefined ? "" : `, home: ${JSON.stringify(home)}`;
    const setup = () => {
      const f = fixture(t, {
        "work/a.yaml": `version: 1\nproviders:\n  - id: antigravity\n    probe: {kind: antigravity${setting}}\n`,
        "bin/agy": agyScript,
      });
      fs.chmodSync(join(f.root, "bin/agy"), 0o700);
      if (home === undefined) f.env.HOME = `${f.env.HOME}/.`;
      return f;
    };
    const { ts } = compareAll(setup, ["--assets", "a.yaml", "--provider", "antigravity"], 0);
    assert.equal(
      fs.readFileSync(join(ts.cwd, "agy-calls"), "utf8"),
      `${ts.cwd}|${expectedHome(ts)}\n`,
      label,
    );
  }

  // Creating a second account directory during the first agy call still probes both.
  const mkdir = execFileSync("which", ["mkdir"], { encoding: "utf8" }).trim();
  const multiSetup = () => {
    const f = fixture(t, {
      "work/a.yaml":
        "version: 1\nproviders:\n" +
        "  - id: first\n    probe: {kind: antigravity, home: acct}\n" +
        "  - id: second\n    probe: {kind: antigravity, home: acct2}\n",
      "bin/agy": `#!/bin/sh\n${mkdir} -p "$PWD/acct2"\nprintf "%s\\n" "$HOME" >> "$PWD/agy-calls"\nprintf "{}\\n"\n`,
    });
    fs.chmodSync(join(f.root, "bin/agy"), 0o700);
    return f;
  };
  const { ts, cliFallback } = compareAll(multiSetup, ["--assets", "a.yaml"], 0, {
    sliceCDefersCwd: true,
  });
  assert.equal(fs.existsSync(join(ts.cwd, "agy-calls")), false);
  assert.equal(fs.readFileSync(join(cliFallback.cwd, "agy-calls"), "utf8"), "acct\nacct2\n");
});

void test("rows 3 and 8 base defers and discrepancies for agy home spellings", (t) => {
  const setup = (home: string) => {
    const f = fixture(t, {
      "work/a.yaml": `version: 1\nproviders:\n  - id: antigravity\n    probe: {kind: antigravity, home: ${JSON.stringify(home)}}\n`,
      "bin/agy": agyScript,
    });
    fs.chmodSync(join(f.root, "bin/agy"), 0o700);
    fs.mkdirSync(join(f.cwd, "home"));
    return f;
  };
  for (const home of ["nope/../h", "sub/..", "sub/../home", "sub/../home/."]) {
    assertCleanBaseDefer(
      () => setup(home),
      ["--assets", "a.yaml", "--provider", "antigravity"],
      "unknown probe identity",
      0,
      { checkAgyAbsent: true },
    );
  }
  // Discrepancy: probe-targets passes directory/ENOTDIR home paths to resolveAssetsTarget -> handler failed:.
  for (const home of ["a.yaml/h", "sub/", "~/"]) {
    const ts = setup(home);
    const res = native(ts, ["--assets", "a.yaml", "--provider", "antigravity"]);
    assert.equal(res.status, "defer", home);
    assert.ok(res.reason.startsWith("handler failed:"), `${home}: ${res.reason}`);
    const veto = setup(home);
    assert.equal(cli(veto, ["--assets", "a.yaml", "--provider", "antigravity"], false).exitCode, 1);
    assert.equal(fs.existsSync(join(veto.cwd, "agy-calls")), false);
  }
});

void test("row 4 unreadable tier settings: plain probe matches Python; capabilities defers cleanly", (t) => {
  const states: readonly [string, (f: Fixture) => void, (f: Fixture) => void][] = [
    [
      "config.toml mode 000",
      (f) => fs.chmodSync(join(f.root, "home/.codex/config.toml"), 0),
      (f) => fs.chmodSync(join(f.root, "home/.codex/config.toml"), 0o600),
    ],
    [
      "account home mode 000",
      (f) => fs.chmodSync(join(f.root, "home/.codex"), 0),
      (f) => fs.chmodSync(join(f.root, "home/.codex"), 0o700),
    ],
    [
      "account home symlink loop",
      (f) => {
        fs.rmSync(join(f.root, "home/.codex"), { recursive: true });
        fs.symlinkSync(".codex", join(f.root, "home/.codex"));
      },
      () => {},
    ],
    [
      "config.toml symlink loop",
      (f) => {
        fs.rmSync(join(f.root, "home/.codex/config.toml"));
        fs.symlinkSync("config.toml", join(f.root, "home/.codex/config.toml"));
      },
      () => {},
    ],
  ];
  for (const [label, block, restore] of states) {
    const setup = () => {
      const f = fixture(t, {
        "work/a.yaml": CODEX,
        "home/.codex/config.toml": 'service_tier = "fast"\n',
      });
      block(f);
      return f;
    };
    compareAll(setup, ["--assets", "a.yaml"], 0, { settle: restore, sliceCDefersCwd: true });
    assertCleanBaseDefer(
      setup,
      ["--capabilities", "--assets", "a.yaml"],
      label.startsWith("config.toml")
        ? "fast-tier config needs Python"
        : "fast-tier config access needs Python",
      0,
      { settle: restore },
    );
  }
  const claudeSetup = () => {
    const f = fixture(t, {
      "work/a.yaml": CLAUDE,
      "home/.claude/settings.json": '{"fastMode": true}\n',
    });
    fs.chmodSync(join(f.root, "home/.claude/settings.json"), 0);
    return f;
  };
  assertCleanBaseDefer(
    claudeSetup,
    ["--capabilities", "--assets", "a.yaml"],
    "fast-tier config needs Python",
    0,
    { settle: (f) => fs.chmodSync(join(f.root, "home/.claude/settings.json"), 0o600) },
  );
});

void test("row 9 permission loss between quota-history preflight and publication", (t) => {
  const runCase = (mode: number) => {
    const f = fixture(t, { "work/a.yaml": CLAUDE });
    const dir = join(f.cwd, "hist");
    fs.mkdirSync(dir);
    const sample = t.mock.fn(
      () => ({ ok: true, result: { used_percent: 20, window: "5h" } }) as const,
    );
    const ledgerArgs = [
      "--assets",
      "a.yaml",
      "--ledger",
      "hist/ledger.jsonl",
      "--provider",
      "claude",
      "--now",
      NOW,
    ];
    try {
      const out = runProbeCommand(ledgerArgs, {
        cwd: f.cwd,
        env: f.env,
        samplers: { claude: () => (fs.chmodSync(dir, mode), sample()) },
      });
      assert.equal(sample.mock.callCount(), 1);
      return out;
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  };
  const noSearch = runCase(0o000);
  assert.equal(noSearch.status, "handled");
  assert.equal(noSearch.exitCode, 0, JSON.stringify(noSearch));
  assert.ok(
    noSearch.stdout.includes("advisory: quota history could not be saved; restore ledger access"),
    noSearch.stdout,
  );
  // Discrepancy: chmod 0o500 causes appendPreflight -> deferNow("ledger path is not writable"),
  // so flushSamples returns false and drops the advisory (exitCode 1, "assets saved but quota history changed").
  const readOnly = runCase(0o500);
  assert.equal(readOnly.status, "handled");
  assert.equal(readOnly.exitCode, 1, JSON.stringify(readOnly));
  assert.ok(readOnly.stdout.includes("assets saved but quota history changed"), readOnly.stdout);
});

void test("generated path spellings, symlinks, and caller cwd/env vs process cwd/env", (t) => {
  const setup = (codexHome = "account") => {
    const f = fixture(t, {
      "work/a.yaml": CODEX,
      "work/cfg/assets.yaml": MANUAL,
      "remote/cfg/assets.yaml": CODEX,
      "work/account/sessions/2026/12/31/rollout-one.jsonl": `${SESSION}\n`,
      "remote/account/sessions/2026/12/31/rollout-one.jsonl": `${SESSION}\n`,
    });
    f.env.CODEX_HOME = codexHome;
    return f;
  };
  for (const spell of ["a.yaml", "./a.yaml", "sub//../a.yaml", "linksub/../a.yaml"]) {
    compareAll(() => setup(), ["--assets", spell, "--provider", "codex"], 3);
  }
  for (const codexHome of ["account", "account/.", "account/", "sub/../account", "jump/../account"])
    compareAll(() => setup(codexHome), ["--assets", "a.yaml", "--provider", "codex"], 3);
  compareAll(
    () => setup(),
    ["--assets", "a.yaml", "--ledger", "sub/../l.jsonl", "--provider", "codex"],
    3,
  );

  // Base clean defers on cross-directory symlink parents and untargeted cwd != process.cwd().
  assertCleanBaseDefer(
    () => setup(),
    ["--assets", "jump/../cfg/assets.yaml", "--provider", "codex"],
    "probe path needs Python path resolution",
    3,
  );
  const untargeted = native(setup(), []);
  assert.equal(untargeted.status, "defer");
  assert.equal(untargeted.reason, "live probe cwd");

  // Discrepancy: probeCodex uses path.join(cwd, display), collapsing nope/.. to work/account/sessions.
  const py = setup("nope/../account");
  const ts = setup("nope/../account");
  const pyOut = oracle(py, ["--assets", "a.yaml", "--provider", "codex"], 0);
  assert.ok(pyOut.stdout.includes("no sessions dir at nope/../account/sessions"));
  const tsOut = native(ts, ["--assets", "a.yaml", "--provider", "codex"]);
  assert.equal(tsOut.status, "handled");
  assert.equal(tsOut.exitCode, 3);
});
