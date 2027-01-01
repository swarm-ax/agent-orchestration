import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  agyScript,
  assertCleanBaseDefer,
  assertHandlerFailedDivergence,
  CLAUDE,
  cli,
  CODEX,
  compareEquivalence,
  EXPIRED_CODEX,
  fixture,
  type Fixture,
  MANUAL,
  native,
  NOW,
  oracle,
  P_AGY,
  P_CAP,
  P_CODEX,
  PYTHON_SYS,
  sessionLine,
  systemBin,
  tree,
} from "../../../tooling/process-fixtures/probe-caller-paths.fixture.ts";
import { dispatchSliceC, routeCommand } from "../../slice-router/entry.ts";
import { runProbeCommand } from "./probe.ts";

void test("poisoned parent account env variables and PATH are ignored by allowlisted fixture env", (t) => {
  const savedEnv = { ...process.env };
  const poisonBox = fixture(t, {
    "work/poison.yaml": "version: 1\nproviders:\n  - id: poison-parent\n",
    "home/.codex/sessions/2026/12/31/rollout-poison.jsonl": `${sessionLine(99)}\n`,
    "poison-bin/python3": "#!/bin/sh\necho poisoned-python >&2\nexit 1\n",
    "poison-bin/mkdir": "#!/bin/sh\necho poisoned-mkdir >&2\nexit 1\n",
  });
  for (const bin of ["poison-bin/python3", "poison-bin/mkdir"])
    fs.chmodSync(join(poisonBox.root, bin), 0o700);
  t.after(() => {
    process.env = savedEnv;
  });
  process.env = {
    ...savedEnv,
    PATH: `${join(poisonBox.root, "poison-bin")}:${savedEnv.PATH ?? "/usr/bin:/bin"}`,
    CODEX_HOME: join(poisonBox.root, "home/.codex"),
    CLAUDE_CONFIG_DIR: join(poisonBox.root, "home/.claude"),
    GEMINI_HOME: join(poisonBox.root, "home/.gemini"),
    ANTIGRAVITY_HOME: join(poisonBox.root, "home/.agy"),
    XDG_CONFIG_HOME: join(poisonBox.root, "xdg-cfg"),
    XDG_STATE_HOME: join(poisonBox.root, "home/.local/state"),
    AGENT_ORCHESTRATION_ASSETS: join(poisonBox.root, "work/poison.yaml"),
  };
  assert.equal(systemBin("mkdir").startsWith(poisonBox.root), false);
  const { vetoBox } = compareEquivalence(() => fixture(t, { "work/a.yaml": CODEX }), P_CODEX, 0);
  assert.ok(vetoBox !== undefined);
  assert.equal(
    fs.readFileSync(join(vetoBox.cwd, "a.yaml"), "utf8").includes("poison-parent"),
    false,
  );
});

void test("row 1 equivalence and clean base defers (capabilities, l.jsonl/., init without adapters)", (t) => {
  const cap = ["--capabilities", "--assets", "m.yaml", "--ledger", "sub/../absent/l.jsonl"];
  compareEquivalence(() => fixture(t, { "work/m.yaml": MANUAL }), cap, 0, "capFallback");
  const withL = () =>
    fixture(t, {
      "work/a.yaml": CODEX,
      "work/l.jsonl": "",
      "empty-codex/sessions/2026/12/31/rollout-one.jsonl": `${sessionLine(92)}\n`,
    });
  compareEquivalence(
    withL,
    ["--assets", "a.yaml", "--ledger", "l.jsonl/.", "--provider", "codex"],
    3,
  );
  assertCleanBaseDefer(
    () => fixture(t),
    ["--init", "--assets", "new.yaml", "--ledger", "nope/../l.jsonl"],
    "probe path needs Python path resolution",
    0,
  );
  const withCodex = () =>
    fixture(t, {
      "work/a.yaml": CODEX,
      "empty-codex/sessions/2026/12/31/rollout-one.jsonl": `${sessionLine(92)}\n`,
    });
  assertCleanBaseDefer(
    withCodex,
    ["--init", "--assets", "nope/../n.yaml"],
    "probe path needs Python path resolution",
    3,
  );
  assertCleanBaseDefer(
    withCodex,
    ["--assets", "a.yaml", "--ledger", "a.yaml/l.jsonl", "--provider", "codex"],
    "split or ordered ledger",
    3,
  );
  assertCleanBaseDefer(
    withCodex,
    ["--assets", "a.yaml", "--ledger", "nope/../l.jsonl", "--provider", "codex"],
    "probe path needs Python path resolution",
    3,
  );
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
    "agy",
  );
  assert.deepEqual(native(withAgy(), ["--assets", "nope/../x.yaml"]), {
    status: "defer",
    reason: "live probe cwd",
  });
});

void test("row 1 known divergences pinned against Python oracle (a.yaml/., ENOTDIR, trailing /)", (t) => {
  // Known divergence 1a: non-capabilities callerPath strips `/.`, editing existing a.yaml instead of treating as absent.
  const dotArgs = ["--assets", "a.yaml/.", "--provider", "codex"];
  const dotPy = fixture(t, { "work/a.yaml": EXPIRED_CODEX });
  assert.ok(oracle(dotPy, dotArgs, 0).stdout.includes("no assets file at a.yaml/."));
  assert.equal(fs.readFileSync(join(dotPy.cwd, "a.yaml"), "utf8"), EXPIRED_CODEX);
  for (const useCli of [false, true]) {
    const box = fixture(t, { "work/a.yaml": EXPIRED_CODEX });
    if (useCli) {
      const out = cli(box, dotArgs, false);
      assert.equal(out.exitCode, 0);
      assert.equal(out.stdout.includes("no assets file at a.yaml/."), false);
    } else {
      const out = native(box, dotArgs);
      assert.equal(out.status, "handled");
      assert.equal(out.exitCode, 0);
      assert.equal(out.stdout.includes("no assets file at a.yaml/."), false);
    }
    assert.notEqual(fs.readFileSync(join(box.cwd, "a.yaml"), "utf8"), EXPIRED_CODEX);
  }
  // Known divergence 1b: resolveAssetsTarget throws AssetsTargetError (handler failed:) -> writes engine-failed marker.
  const manual = () => fixture(t, { "work/a.yaml": MANUAL });
  const check = (f: Fixture) =>
    assert.equal(fs.readFileSync(join(f.cwd, "a.yaml"), "utf8"), MANUAL);
  assertHandlerFailedDivergence(
    manual,
    ["--assets", "a.yaml/x.yaml", "--provider", "manual"],
    0,
    check,
  );
  assertHandlerFailedDivergence(manual, ["--init", "--assets", "a.yaml/n.yaml"], 1, check);
  assertHandlerFailedDivergence(manual, ["--assets", "a.yaml/", "--provider", "manual"], 0, check);
});

void test("row 2 pin precedence (with Python oracle) and separate absent-HOME check", (t) => {
  const pins = [
    [
      "engine: python beats AO_ENGINE=ts",
      "    engine: python\n",
      "ts",
      "runtime engine python",
      { engine: "python" },
    ],
    [
      "slice_overrides.probe: python beats engine: ts",
      "    engine: ts\n    slice_overrides:\n      probe: python\n",
      "ts",
      "explicit override",
      { engine: "ts", slice_overrides: { probe: "python" } },
    ],
    [
      "AO_ENGINE=python beats engine: ts",
      "    engine: ts\n",
      "python",
      "runtime engine python",
      { engine: "ts" },
    ],
  ] as const;
  for (const [label, body, aoEngine, expectedReason, runtime] of pins) {
    const f = fixture(t, {
      "work/pin.yaml": `version: 1\npreferences:\n  runtime:\n${body}providers:\n  - id: manual\n`,
    });
    f.env.AGENT_ORCHESTRATION_ASSETS = join(f.cwd, "pin.yaml");
    f.env.AO_ENGINE = aoEngine;
    const pyOut = oracle(f, [], 0);
    const fb = cli(f, [], true);
    assert.deepEqual([fb.exitCode, fb.stdout], [pyOut.status, pyOut.stdout], label);
    const veto = cli(f, [], false);
    assert.equal(veto.exitCode, 1, label);
    assert.ok(veto.stderr.includes("Python is unavailable in this release"), veto.stderr);
    const assetsObj = { preferences: { runtime } };
    assert.deepEqual(native(f, [], assetsObj), { status: "defer", reason: expectedReason });
    // Same pin precedence in-process with HOME absent (never unset HOME in a child process).
    const noHomeEnv = { ...f.env };
    delete noHomeEnv.HOME;
    delete noHomeEnv.AGENT_ORCHESTRATION_ASSETS;
    const route = routeCommand("probe", {
      nativeAvailable: false,
      nodeAvailable: true,
      env: noHomeEnv,
      allowPython: false,
      assets: assetsObj,
    });
    assert.equal(route.runtime, "unavailable", label);
    assert.ok(route.reason.includes("Python is unavailable in this release"), label);
  }
  const f = fixture(t, { "work/assets.yaml": MANUAL });
  const env = { ...f.env };
  delete env.HOME;
  const before = tree(f);
  assert.deepEqual(
    dispatchSliceC("probe", ["--assets", "assets.yaml", "--now", NOW], {
      cwd: f.cwd,
      route: { nativeAvailable: false, nodeAvailable: true, env, assets: {} },
    }),
    { status: "defer", reason: "home directory unknown" },
  );
  assert.deepEqual(tree(f), before);
});

void test("rows 3 and 8 equivalence, base defers, and known divergence 2 for agy homes", (t) => {
  const mkAgy = (home: string | undefined) => {
    const setting = home === undefined ? "" : `, home: ${JSON.stringify(home)}`;
    const f = fixture(t, {
      "work/a.yaml": `version: 1\nproviders:\n  - id: antigravity\n    probe: {kind: antigravity${setting}}\n`,
      "bin/agy": agyScript,
    });
    fs.chmodSync(join(f.root, "bin/agy"), 0o700);
    fs.mkdirSync(join(f.cwd, "home"), { recursive: true });
    if (home === undefined) f.env.HOME = `${f.env.HOME}/.`;
    return f;
  };
  for (const [label, home, expectedHome, veto] of [
    ["~/provider", "~/provider", (f: Fixture) => `${f.env.HOME}/provider`, true],
    ["sub/.", "sub/.", () => "sub/.", true],
    [".", ".", () => ".", false],
    ["acct/.", "acct/.", () => "acct/.", false],
    ["HOME ending in /.", undefined, (f: Fixture) => `${f.env.HOME}`, true],
    ["linkparent -> sub/..", "linkparent", () => "linkparent", true],
  ] as const) {
    const { ts } = compareEquivalence(() => mkAgy(home), P_AGY, 0, veto ? "default" : "noVeto");
    assert.equal(
      fs.readFileSync(join(ts.cwd, "agy-calls"), "utf8"),
      `${ts.cwd}|${expectedHome(ts)}\n`,
      label,
    );
  }
  const { ts, fallbackBox } = compareEquivalence(
    () => {
      const f = fixture(t, {
        "work/a.yaml":
          "version: 1\nproviders:\n  - id: first\n    probe: {kind: antigravity, home: acct}\n  - id: second\n    probe: {kind: antigravity, home: acct2}\n",
        "bin/agy": `#!/bin/sh\n${systemBin("mkdir")} -p "$PWD/acct2"\nprintf "%s\\n" "$HOME" >> "$PWD/agy-calls"\nprintf "{}\\n"\n`,
      });
      fs.chmodSync(join(f.root, "bin/agy"), 0o700);
      return f;
    },
    ["--assets", "a.yaml"],
    0,
    "deferCwdFallback",
  );
  assert.equal(fs.existsSync(join(ts.cwd, "agy-calls")), false);
  assert.equal(fs.readFileSync(join(fallbackBox?.cwd ?? "", "agy-calls"), "utf8"), "acct\nacct2\n");
  for (const [idx, home] of ["nope/../h", "sub/..", "sub/../home", "sub/../home/."].entries())
    assertCleanBaseDefer(
      () => mkAgy(home),
      P_AGY,
      "unknown probe identity",
      0,
      idx === 0 ? "agy" : "sliceOnly",
    );
  // Known divergence 2: probe-targets passes directory/ENOTDIR home paths to resolveAssetsTarget -> handler failed:.
  for (const [home, expectedHome] of [
    ["a.yaml/h", () => "a.yaml/h"],
    ["sub/", () => "sub/"],
    ["~/", (f: Fixture) => `${f.env.HOME}/`],
  ] as const) {
    assertHandlerFailedDivergence(
      () => mkAgy(home),
      P_AGY,
      0,
      (f, ran) => {
        if (ran)
          assert.equal(
            fs.readFileSync(join(f.cwd, "agy-calls"), "utf8"),
            `${f.cwd}|${expectedHome(f)}\n`,
          );
        else assert.equal(fs.existsSync(join(f.cwd, "agy-calls")), false);
      },
    );
  }
});

void test("row 4 unreadable tier settings: targeted dispatchSliceC and CLI match Python; capabilities defers", (t) => {
  const isRoot = process.geteuid?.() === 0;
  const states: readonly [string, boolean, (f: Fixture) => void][] = [
    ["config.toml mode 000", true, (f) => fs.chmodSync(join(f.root, "empty-codex/config.toml"), 0)],
    ["account home mode 000", true, (f) => fs.chmodSync(join(f.root, "empty-codex"), 0)],
    [
      "account home symlink loop",
      false,
      (f) => (
        fs.rmSync(join(f.root, "empty-codex"), { recursive: true }),
        fs.symlinkSync("empty-codex", join(f.root, "empty-codex"))
      ),
    ],
    [
      "config.toml symlink loop",
      false,
      (f) => (
        fs.rmSync(join(f.root, "empty-codex/config.toml")),
        fs.symlinkSync("config.toml", join(f.root, "empty-codex/config.toml"))
      ),
    ],
  ];
  for (const [label, needsNonRoot, block] of states) {
    if (needsNonRoot && isRoot) continue;
    const setup = () => {
      const f = fixture(t, {
        "work/a.yaml": CODEX,
        "empty-codex/config.toml": 'service_tier = "fast"\n',
      });
      block(f);
      return f;
    };
    const veto = label === "config.toml mode 000" || label === "account home symlink loop";
    const { slice } = compareEquivalence(setup, P_CODEX, 0, veto ? "default" : "noVeto");
    // Assertion depends on unreadability: readable 0600 config.toml prints "restore ... service_tier".
    assert.equal(slice.status, "handled");
    assert.equal(slice.stdout.includes("service_tier"), false);
    assert.equal(slice.stdout.includes("restore "), false);
    if (label === "config.toml mode 000" || label === "account home mode 000")
      compareEquivalence(setup, ["--assets", "a.yaml"], 0, "deferCwdVeto");
    assertCleanBaseDefer(
      setup,
      P_CAP,
      label.startsWith("config.toml")
        ? "fast-tier config needs Python"
        : "fast-tier config access needs Python",
      0,
      veto ? "full" : "sliceOnly",
    );
  }
  if (!isRoot) {
    assertCleanBaseDefer(
      () => {
        const f = fixture(t, {
          "work/a.yaml": CLAUDE,
          "empty-claude/settings.json": '{"fastMode": true}\n',
        });
        fs.chmodSync(join(f.root, "empty-claude/settings.json"), 0);
        return f;
      },
      P_CAP,
      "fast-tier config needs Python",
      0,
      "sliceOnly",
    );
  }
});

void test("row 9 permission loss and symlink retarget during quota-history publication", (t) => {
  if (process.geteuid?.() === 0) return;
  const scriptsDir = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
  const pyScript = `
import os, sys, types
sys.path.insert(0, sys.argv[1])
import orch_core as core
def fake_claude(cfg, now):
    os.replace("next-hist", "hist") if sys.argv[3] == "retarget" else os.chmod(sys.argv[2], int(sys.argv[3], 8))
    return {"used_percent": 20, "window": "5h"}, None
core.probe_claude = fake_claude
ns = types.SimpleNamespace(
    command="probe", assets="a.yaml", catalog=None, now="${NOW}",
    provider="claude", ledger="hist/ledger.jsonl", init=False, fresh=False, full=False,
    capabilities=False, available=None, low_threshold=None, exhausted_threshold=None,
)
sys.exit(core.probe(ns))
`;
  const runCase = (change: number | "retarget") => {
    const setup = () => {
      const f = fixture(t, { "work/a.yaml": CLAUDE });
      const dir = join(f.cwd, "hist");
      if (change === "retarget") {
        for (const target of ["before", "after"]) fs.mkdirSync(join(f.cwd, target));
        fs.symlinkSync("before", dir);
        fs.symlinkSync("after", join(f.cwd, "next-hist"));
      } else fs.mkdirSync(dir);
      return { f, dir };
    };
    const { f: pyBox, dir: pyHist } = setup();
    let pyStdout = "";
    try {
      const pyRes = spawnSync(
        PYTHON_SYS(),
        ["-I", "-B", "-c", pyScript, scriptsDir, pyHist, change.toString(8)],
        {
          cwd: pyBox.cwd,
          env: { ...pyBox.env, AO_ENGINE: "python" },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      assert.ifError(pyRes.error);
      assert.equal(pyRes.signal, null);
      assert.equal(pyRes.status, 0, pyRes.stderr + pyRes.stdout);
      pyStdout = pyRes.stdout;
    } finally {
      if (change !== "retarget") fs.chmodSync(pyHist, 0o700);
    }
    assert.ok(fs.readFileSync(join(pyBox.cwd, "a.yaml"), "utf8").includes("status: ok"));
    const { f, dir } = setup();
    const sample = t.mock.fn(() => {
      if (change === "retarget") fs.renameSync(join(f.cwd, "next-hist"), dir);
      else fs.chmodSync(dir, change);
      return { ok: true, result: { used_percent: 20, window: "5h" } } as const;
    });
    let out: ReturnType<typeof runProbeCommand>;
    try {
      out = runProbeCommand(
        [
          "--assets",
          "a.yaml",
          "--ledger",
          "hist/ledger.jsonl",
          "--provider",
          "claude",
          "--now",
          NOW,
        ],
        { cwd: f.cwd, env: f.env, samplers: { claude: sample } },
      );
    } finally {
      if (change !== "retarget") fs.chmodSync(dir, 0o700);
    }
    assert.equal(sample.mock.callCount(), 1);
    assert.equal(out.status, "handled");
    assert.ok(fs.readFileSync(join(f.cwd, "a.yaml"), "utf8").includes("status: ok"));
    const advisory = "advisory: quota history could not be saved; restore ledger access";
    if (change === "retarget") {
      assert.ok(!pyStdout.includes(advisory), pyStdout);
      assert.ok(fs.readFileSync(join(pyHist, "ledger.jsonl"), "utf8").includes('"quota-sample"'));
      assert.deepEqual(fs.readdirSync(join(pyBox.cwd, "before")), []);
      assert.equal(out.exitCode, 1, out.stdout);
      assert.ok(out.stdout.includes("assets saved but quota history changed"), out.stdout);
      assert.deepEqual(fs.readdirSync(join(f.cwd, "before")), []);
    } else {
      assert.ok(pyStdout.includes(advisory), pyStdout);
      assert.deepEqual(fs.readdirSync(pyHist), []);
      assert.equal(out.exitCode, 0, out.stdout);
      assert.equal(out.stdout, pyStdout);
    }
    assert.deepEqual(fs.readdirSync(dir), []);
  };
  runCase("retarget");
  runCase(0o000);
  runCase(0o500);
});

void test("generated path spellings, distinct symlink targets, and known divergence 4", (t) => {
  const setup = (codexHome = "account") => {
    const f = fixture(t, {
      "work/a.yaml": CODEX,
      "work/cfg/assets.yaml": MANUAL,
      "remote/cfg/assets.yaml": CODEX,
      // Distinct percentages (25% ok vs 92% low) so jump/../account cannot false-pass by hitting work/account.
      "work/account/sessions/2026/12/31/rollout-one.jsonl": `${sessionLine(25)}\n`,
      "remote/account/sessions/2026/12/31/rollout-one.jsonl": `${sessionLine(92)}\n`,
    });
    f.env.CODEX_HOME = codexHome;
    return f;
  };
  for (const spell of ["a.yaml", "./a.yaml", "sub//../a.yaml", "linksub/../a.yaml"])
    compareEquivalence(
      () => setup(),
      ["--assets", spell, "--provider", "codex"],
      0,
      spell === "linksub/../a.yaml" ? "default" : "noVeto",
    );
  for (const codexHome of ["account", "account/.", "account/", "sub/../account"])
    compareEquivalence(
      () => setup(codexHome),
      P_CODEX,
      0,
      codexHome === "account/." ? "default" : "noVeto",
    );
  compareEquivalence(
    () => setup(),
    ["--assets", "a.yaml", "--ledger", "sub/../l.jsonl", "--provider", "codex"],
    0,
  );
  assertCleanBaseDefer(
    () => setup(),
    ["--assets", "jump/../cfg/assets.yaml", "--provider", "codex"],
    "probe path needs Python path resolution",
    0,
  );
  assert.deepEqual(native(setup(), []), { status: "defer", reason: "live probe cwd" });

  // Known divergence 4: probeCodex joins with path.join, lexically collapsing `..` before symlinks or missing dirs.
  for (const [codexHome, pyRc, pySnippet] of [
    ["jump/../account", 3, "92% of 5h"],
    ["nope/../account", 0, "no sessions dir at nope/../account/sessions"],
  ] as const) {
    assert.ok(oracle(setup(codexHome), P_CODEX, pyRc).stdout.includes(pySnippet));
    const tsBox = setup(codexHome);
    const tsOut = native(tsBox, P_CODEX);
    assert.equal(tsOut.status, "handled");
    assert.equal(tsOut.exitCode, 0);
    assert.ok(tsOut.stdout.includes("1 ok"));
    assert.ok(fs.readFileSync(join(tsBox.cwd, "a.yaml"), "utf8").includes("used_percent: 25"));
    const vetoBox = setup(codexHome);
    const veto = cli(vetoBox, P_CODEX, false);
    assert.equal(veto.exitCode, 0);
    assert.ok(veto.stdout.includes("1 ok"));
    assert.ok(fs.readFileSync(join(vetoBox.cwd, "a.yaml"), "utf8").includes("used_percent: 25"));
  }
});
