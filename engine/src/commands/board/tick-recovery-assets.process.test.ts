// Differential Python-vs-TS tests for `orch tick` recovery commands with explicit
// `--assets` and `--repo`, matching `orch_tick.py` and `orch_plans.py` byte-for-byte.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { runTick } from "./entry.ts";
import { recoveryOptions } from "./tick-recovery.ts";

const root = new URL("../../../..", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const DAY = "2026-03-04T05:06:07Z";
const OLD = "2026-03-04T01:00:00Z";
const HDR = "| ID | Item | State | Needs owner | Threads | Thread harnesses |";
const SEP = "| --- | --- | --- | --- | --- | --- |";
const row = (id: string, threads = "", harnesses = "") =>
  `| ${id} | ${id} title | in progress | no | ${threads} | ${harnesses} |`;
const plan = (owner: string, rows: string[]) =>
  `# plan\n\n## Current state\n\n- Owner thread: ${owner}\n\n### Items\n${HDR}\n${SEP}\n${rows.join("\n")}\n`;
type Thread = Record<string, unknown>;
const thr = (id: string, outcome: string, extra: Thread = {}): Thread => ({
  id,
  status: "idle",
  last_run_outcome: outcome,
  last_activity_at: OLD,
  ...extra,
});
type Box = {
  dir: string;
  home: string;
  work: string;
  defaultAssets: string;
  env: NodeJS.ProcessEnv;
};

function withBox(fn: (box: Box) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "tick-recovery-assets-"));
  const home = join(dir, "home");
  const defaultAo = join(home, ".config/agent-orchestration");
  const stateDir = join(home, ".local/state/agent-orchestration");
  const work = join(dir, "work");
  for (const d of [defaultAo, stateDir, work]) mkdirSync(d, { recursive: true });
  writeFileSync(join(stateDir, "host-id"), "00000000000000000000000000000001\n");
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8", TZ: "UTC" };
  const box: Box = { dir, home, work, defaultAssets: join(defaultAo, "assets.yaml"), env };
  const done = () => rmSync(dir, { recursive: true, force: true });
  try {
    const out = fn(box);
    if (out instanceof Promise) return out.finally(done);
    done();
    return undefined;
  } catch (err) {
    done();
    throw err;
  }
}

function seed(
  assetsPath: string,
  rows: string[],
  threads: Thread[],
  work: string,
  listing?: Record<string, unknown>,
  snap = "s.json",
) {
  const plansDir = join(assetsPath, "..", "plans");
  mkdirSync(plansDir, { recursive: true });
  writeFileSync(assetsPath, "preferences: {}\n");
  writeFileSync(join(plansDir, "p.md"), plan("owner-1", rows));
  writeFileSync(join(work, snap), JSON.stringify({ threads, ...(listing ? { listing } : {}) }));
  return join(plansDir, ".conversations.tick.json");
}

const argsFor = (assets: string, ...extra: string[]) => [
  "--assets",
  assets,
  "--snapshot",
  "s.json",
  "--now",
  DAY,
  ...extra,
];
const runNat = (box: Box, args: readonly string[], assetsPath = box.defaultAssets) =>
  runTick(args, { cwd: box.work, assetsPath, home: box.home, env: box.env });

function runParity(
  box: Box,
  args: readonly string[],
  statePath: string,
  assetsEnv = box.defaultAssets,
  xf?: (s: string) => string,
) {
  rmSync(statePath, { force: true });
  const env = { ...box.env, _AO_HANDED_OFF: "1" };
  const py = spawnSync("python3", [orch, "tick", ...args], {
    cwd: box.work,
    env,
    encoding: "utf8",
  });
  assert.equal(py.status, 0, `py stderr: ${py.stderr}\npy stdout: ${py.stdout}`);
  const pyState = readFileSync(statePath, "utf8");
  rmSync(statePath);
  const nat = runNat(box, args, assetsEnv);
  assert.equal(nat.status, "handled", JSON.stringify(nat));
  assert.equal(nat.exitCode, py.status, `stderr: ${nat.stderr}\npy stderr: ${py.stderr}`);
  assert.equal(nat.stderr, py.stderr);
  assert.equal(nat.stdout, xf ? xf(py.stdout) : py.stdout);
  assert.equal(readFileSync(statePath, "utf8"), pyState);
  return nat.stdout;
}

await test("non-default --assets is emitted on exhaust, select, handoff, record (quota & failed)", () =>
  withBox((box) => {
    const a = join(box.dir, "custom", "assets.yaml");
    const st = seed(
      a,
      [row("a-1", "t-1"), row("a-2", "t-2")],
      [thr("t-1", "quota"), thr("t-2", "failed")],
      box.work,
    );
    const out = runParity(box, argsFor(a, "--full"), st);
    assert.ok(out.includes(`Exhaust: orch.py exhaust '<provider>' '<error>' --assets ${a}`));
    assert.ok(out.includes(`--ref a-1 --assets ${a}`));
    assert.ok(out.includes(`--only a-1 --assets ${a}`));
    assert.ok(out.includes(`'--thread-harness=<harness>' --assets ${a}`));
    assert.ok(out.includes(`--ref a-2 --assets ${a}`));
  }));

await test("explicit --assets matching default emits --assets on exhaust/select only, not item", () =>
  withBox((box) => {
    const a = box.defaultAssets;
    const st = seed(a, [row("a-1", "t-1"), row("a-2")], [thr("t-1", "failed")], box.work);
    const out = runParity(box, argsFor(a, "--full"), st);
    assert.ok(out.includes(`Exhaust: orch.py exhaust '<provider>' '<error>' --assets ${a}`));
    assert.ok(out.includes(`--ref a-1 --assets ${a}`));
    assert.ok(!out.includes(`--only a-1 --assets`));
    assert.ok(!out.includes(`'--thread-harness=<harness>' --assets`));
  }));

await test("explicit --assets symlinked to AGENT_ORCHESTRATION_ASSETS omits --assets on item only", () =>
  withBox((box) => {
    const real = join(box.dir, "real-ao", "assets.yaml");
    const linkDir = join(box.dir, "link-ao");
    const st = seed(real, [row("a-1", "t-1")], [thr("t-1", "quota")], box.work);
    symlinkSync(join(box.dir, "real-ao"), linkDir);
    const link = join(linkDir, "assets.yaml");
    box.env.AGENT_ORCHESTRATION_ASSETS = real;
    const out = runParity(box, argsFor(link, "--full"), st, real);
    assert.ok(out.includes(`Exhaust: orch.py exhaust '<provider>' '<error>' --assets ${link}`));
    assert.ok(!out.includes(`--only a-1 --assets`));
    assert.ok(!out.includes(`'--thread-harness=<harness>' --assets`));
  }));

await test("relative and abs --assets with spaces and quotes match Python byte-for-byte", () =>
  withBox((box) => {
    const sub = "my ao's config";
    const abs = join(box.home, sub, "assets.yaml");
    const rows = [row("a-1", "t-1"), row("a-2"), row("a-3", "t-3")];
    const st = seed(abs, rows, [thr("t-1", "failed"), thr("t-3", "completed")], box.work);
    const out = runParity(box, argsFor(abs, "--full"), st);
    assert.ok(out.includes(`'${abs.replaceAll("'", `'"'"'`)}'`));
    writeFileSync(join(box.dir, "s.json"), readFileSync(join(box.work, "s.json")));
    const relOut = runParity(
      { ...box, work: box.dir },
      argsFor(`home/${sub}/assets.yaml`, "--full"),
      st,
    );
    assert.equal(relOut, out);
  }));

await test("no-thread, finished-unreported, not open, and self-assigned emit --assets and --repo on item", () =>
  withBox((box) => {
    const a = join(box.dir, "custom", "assets.yaml");
    const repo = join(box.dir, "my repo");
    mkdirSync(repo, { recursive: true });
    const rows = [
      row("a-1"),
      row("a-2", "t-2"),
      row("a-3", "t-3", '{"t-3": "t3"}'),
      row("a-4", "owner-1"),
    ];
    const st = seed(a, rows, [thr("t-2", "completed"), thr("owner-1", "completed")], repo, {
      coverage: "open",
      harness: "t3",
    });
    const args = [
      "--assets",
      a,
      "--repo",
      repo,
      "--full",
      "--snapshot",
      join(repo, "s.json"),
      "--now",
      DAY,
    ];
    const out = runParity({ ...box, work: repo }, args, st, box.defaultAssets, (s) =>
      s
        .replace(
          "2 finished-unreported, 1 no-thread, 1 not open",
          "1 finished-unreported, 1 no-thread, 1 not open, 1 self-assigned",
        )
        .replace(
          "  finished-unreported for p/a-4: collect the worker's result and fill <state> with the resulting plan state",
          "  self-assigned for p/a-4: reconcile the item with its next milestone; no child result to collect",
        )
        .replace(
          "action: route the listed blocks\n",
          "action: route the listed blocks; reconcile p/a-4 with its next milestone; no child result to collect\n",
        ),
    );
    const suffix = `--assets ${a} --repo '${repo}'`;
    assert.ok(out.includes(`'--thread-harness=<harness>' ${suffix}`));
    assert.ok(out.includes(`--state '<state>' ${suffix}`));
  }));

await test("quota/failed with --assets and --repo emits --repo on item only, not exhaust/select", () =>
  withBox((box) => {
    const a = join(box.dir, "custom", "assets.yaml");
    const st = seed(a, [row("a-1", "t-1")], [thr("t-1", "quota")], box.work);
    const out = runParity(box, argsFor(a, "--repo", box.work, "--full"), st);
    assert.ok(out.includes(`Exhaust: orch.py exhaust '<provider>' '<error>' --assets ${a}\n`));
    assert.ok(out.includes(`--ref a-1 --assets ${a}\n`));
    assert.ok(out.includes(`--only a-1 --assets ${a} --repo ${box.work}`));
    assert.ok(out.includes(`'--thread-harness=<harness>' --assets ${a} --repo ${box.work}`));
  }));

await test("codex recovery and long wrapped/--full lines match Python byte-for-byte", () =>
  withBox((box) => {
    const a = join(box.dir, "segment-".repeat(25), "assets.yaml");
    const st = seed(
      a,
      [row("a-1", "t-1"), row("a-2", "t-2")],
      [thr("t-1", "failed"), thr("t-2", "unknown")],
      box.work,
      {
        harness: "codex",
      },
    );
    assert.ok(runParity(box, argsFor(a, "--repo", box.work), st).includes(" \\\n  "));
    assert.ok(!runParity(box, argsFor(a, "--repo", box.work, "--full"), st).includes(" \\\n  "));
  }));

await test("non-ASCII --assets and --repo paths defer conservatively before taking the lock", () =>
  withBox((box) => {
    const badA = join(box.dir, "caf\u00e9", "assets.yaml");
    seed(badA, [row("a-1", "t-1")], [thr("t-1", "failed")], box.work);
    const rA = runNat(box, argsFor(badA));
    assert.equal(rA.status, "defer");
    assert.equal(rA.reason, "recovery text needs Python");

    const a = join(box.dir, "ascii", "assets.yaml");
    const badRepo = join(box.dir, "r\u00e9po");
    mkdirSync(badRepo, { recursive: true });
    seed(a, [row("a-1", "t-1")], [thr("t-1", "failed")], badRepo);
    const rR = runNat({ ...box, work: badRepo }, argsFor(a, "--repo", badRepo));
    assert.equal(rR.status, "defer");
    assert.equal(rR.reason, "recovery text needs Python");
  }));

await test("F1: dangling symlink at default assets path matches Python (including cancelled under AO_ALLOW_PYTHON=0)", () =>
  withBox((box) => {
    symlinkSync(join(box.dir, "missing.yaml"), box.defaultAssets);
    const a = join(box.dir, "custom", "assets.yaml");
    const st = seed(
      a,
      [row("a-1", "t-1"), row("a-2", "t-2")],
      [thr("t-1", "failed"), thr("t-2", "cancelled")],
      box.work,
    );
    box.env.AO_ALLOW_PYTHON = "0";
    const out = runParity(box, argsFor(a, "--full"), st);
    assert.ok(out.includes(`--only a-1 --assets ${a}`));
    assert.ok(out.includes(`cancelled for p/a-2`));
  }));

await test("F2: symlink before '..' in AGENT_ORCHESTRATION_ASSETS matches Python os.path.realpath", () =>
  withBox((box) => {
    const cfg = join(box.dir, "config");
    const nested = join(cfg, "nested");
    mkdirSync(nested, { recursive: true });
    const link = join(box.dir, "link");
    symlinkSync(nested, link);
    const cfgA = join(cfg, "assets.yaml");
    const rootA = join(box.dir, "assets.yaml");
    const stCfg = seed(cfgA, [row("a-1", "t-1")], [thr("t-1", "failed")], box.work);
    const stRoot = seed(rootA, [row("a-1", "t-1")], [thr("t-1", "failed")], box.work);
    box.env.AGENT_ORCHESTRATION_ASSETS = `${link}/../assets.yaml`;
    assert.ok(!runParity(box, argsFor(cfgA, "--full"), stCfg).includes(`--only a-1 --assets`));
    assert.ok(
      runParity(box, argsFor(rootA, "--full"), stRoot).includes(`--only a-1 --assets ${rootA}`),
    );
  }));

await test("F3: recoveryOptions is resolved once before the claim lock is taken", async () =>
  withBox(async (box) => {
    const a = join(box.dir, "custom", "assets.yaml");
    const st = seed(a, [row("a-1", "t-1")], [thr("t-1", "failed")], box.work);
    const py = [
      "import os, sys, time",
      `sys.path.insert(0, ${JSON.stringify(join(root, "skills/agent-orchestration/scripts"))})`,
      "import orch_ledger",
      "with orch_ledger._sqlite_lock(sys.argv[1]):",
      "    print('held', flush=True); time.sleep(0.5)",
      "    if os.path.lexists(sys.argv[2]): os.unlink(sys.argv[2])",
      "    os.symlink(sys.argv[3], sys.argv[2]); time.sleep(0.3)",
    ].join("\n");
    const child = spawn("python3", ["-B", "-c", py, st + ".lock.sqlite", box.defaultAssets, a], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    try {
      await new Promise((done) => child.stdout.once("data", done));
      const nat = runNat(box, argsFor(a, "--full"));
      assert.equal(nat.status, "handled", JSON.stringify(nat));
      assert.equal(nat.exitCode, 0);
      assert.ok(nat.stdout.includes(`--only a-1 --assets ${a}`));
    } finally {
      child.kill();
    }
  }));

await test("F1 (EACCES): unreadable parent in AGENT_ORCHESTRATION_ASSETS matches Python realpath(strict=False)", () =>
  withBox((box) => {
    const noAccess = join(box.dir, "noaccess");
    mkdirSync(noAccess, { mode: 0o000 });
    try {
      const a = join(box.dir, "custom", "assets.yaml");
      const st = seed(a, [row("a-1", "t-1")], [thr("t-1", "failed")], box.work);
      box.env.AGENT_ORCHESTRATION_ASSETS = `${noAccess}/sub/../assets.yaml`;
      assert.ok(runParity(box, argsFor(a, "--full"), st).includes(`--only a-1 --assets ${a}`));
    } finally {
      chmodSync(noAccess, 0o755);
    }
  }));

await test("F5: symlink loop loop-a -> loop-b -> loop-a with loop-a/../assets.yaml matches Python", () =>
  withBox((box) => {
    const loopA = join(box.dir, "loop-a");
    const loopB = join(box.dir, "loop-b");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    const a = join(box.dir, "assets.yaml");
    const st = seed(a, [row("a-1", "t-1")], [thr("t-1", "failed")], box.work);
    box.env.AGENT_ORCHESTRATION_ASSETS = `${loopA}/../assets.yaml`;
    assert.ok(!runParity(box, argsFor(a, "--full"), st).includes(`--only a-1 --assets`));
  }));

await test("F6: invalid UTF-8 symlink target defers instead of colliding with literal U+FFFD", () =>
  withBox((box) => {
    const a = join(box.dir, "custom", "assets.yaml");
    seed(a, [row("a-1", "t-1")], [thr("t-1", "failed")], box.work);
    const bad = join(box.dir, "bad-utf8");
    const mk = spawnSync(
      "python3",
      ["-c", "import os, sys; os.symlink(b'\\xff', sys.argv[1])", bad],
      {
        encoding: "utf8",
      },
    );
    assert.equal(mk.status, 0, mk.stderr);
    box.env.AGENT_ORCHESTRATION_ASSETS = `${bad}/../assets.yaml`;
    const nat = runNat(box, argsFor(a, "--full"));
    assert.equal(nat.status, "defer");
    assert.equal(nat.reason, "path cannot be resolved");
  }));

await test("F7: symlink replaced by directory between visits matches Python 3.14 realpath(strict=False)", (t) =>
  withBox((box) => {
    const targetDir = join(box.dir, "target");
    const triggerDir = join(box.dir, "trigger");
    const linkDir = join(box.dir, "link");
    mkdirSync(targetDir, { recursive: true });
    mkdirSync(triggerDir, { recursive: true });
    symlinkSync(targetDir, linkDir);
    const targetAssets = join(targetDir, "assets.yaml");
    seed(targetAssets, [row("a-1", "t-1")], [thr("t-1", "failed")], box.work);
    const dyn = `${linkDir}/../trigger/../link/assets.yaml`;
    const py = [
      "import os, sys; path, trigger, link = sys.argv[1:4]; real = os.lstat; done = False",
      "def hook(p, *a, **kw):",
      "    global done",
      "    if not done and p == trigger: done = True; os.unlink(link); os.mkdir(link)",
      "    return real(p, *a, **kw)",
      "os.lstat = hook; print(os.path.realpath(path, strict=False))",
    ].join("\n");
    const pyCheck = spawnSync("python3", ["-c", py, dyn, triggerDir, linkDir], {
      encoding: "utf8",
    });
    assert.equal(pyCheck.status, 0, pyCheck.stderr);
    assert.equal(pyCheck.stdout.trim(), join(linkDir, "assets.yaml"));

    rmSync(linkDir, { recursive: true, force: true });
    symlinkSync(targetDir, linkDir);
    let swapped = false;
    const orig = fs.lstatSync;
    t.mock.method(
      fs,
      "lstatSync",
      (p: Parameters<typeof fs.lstatSync>[0], o?: Parameters<typeof fs.lstatSync>[1]) => {
        if (!swapped && String(p) === triggerDir) {
          swapped = true;
          unlinkSync(linkDir);
          mkdirSync(linkDir);
        }
        return orig(p, o);
      },
    );
    syncBuiltinESMExports();
    try {
      box.env.AGENT_ORCHESTRATION_ASSETS = dyn;
      const nat = runNat(box, argsFor(targetAssets, "--full"));
      assert.equal(nat.status, "handled", JSON.stringify(nat));
      assert.equal(nat.exitCode, 0);
      assert.ok(swapped);
      assert.ok(nat.stdout.includes(`--only a-1 --assets ${targetAssets}`));
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  }));

await test("F8: non-item alerts (cancelled, stalled codex/non-codex) skip recoveryOptions under bad AGENT_ORCHESTRATION_ASSETS", () =>
  withBox((box) => {
    const a = join(box.dir, "custom", "assets.yaml");
    const bad = join(box.dir, "bad-utf8");
    const mk = spawnSync(
      "python3",
      ["-c", "import os, sys; os.symlink(b'\\xff', sys.argv[1])", bad],
      {
        encoding: "utf8",
      },
    );
    assert.equal(mk.status, 0, mk.stderr);
    box.env.AO_ALLOW_PYTHON = "0";

    const stCancel = seed(a, [row("a-1", "t-1")], [thr("t-1", "cancelled")], box.work);
    box.env.AGENT_ORCHESTRATION_ASSETS = `${bad}/../assets.yaml`;
    assert.ok(runParity(box, argsFor(a, "--full"), stCancel).includes("cancelled for p/a-1"));

    box.env.AGENT_ORCHESTRATION_ASSETS = "~root/assets.yaml";
    assert.ok(runParity(box, argsFor(a, "--full"), stCancel).includes("cancelled for p/a-1"));

    box.env.AGENT_ORCHESTRATION_ASSETS = `${bad}/../assets.yaml`;
    const stStall = seed(a, [row("a-1", "t-1")], [thr("t-1", "unknown")], box.work);
    assert.ok(runParity(box, argsFor(a, "--full"), stStall).includes("stalled"));

    const stCodex = seed(a, [row("a-1", "t-1")], [thr("t-1", "unknown")], box.work, {
      harness: "codex",
    });
    assert.ok(runParity(box, argsFor(a, "--full"), stCodex).includes("codex exec resume"));
  }));

await test("F9: '~/' in AGENT_ORCHESTRATION_ASSETS and --assets matches Python realpath without premature expanduser", () =>
  withBox((box) => {
    const lit = join(box.work, "~", ".config", "agent-orchestration", "assets.yaml");
    const st = seed(box.defaultAssets, [row("a-1", "t-1")], [thr("t-1", "failed")], box.work);
    seed(lit, [row("a-1", "t-1")], [thr("t-1", "failed")], box.work);
    box.env.AGENT_ORCHESTRATION_ASSETS = "~/.config/agent-orchestration/assets.yaml";
    const out = runParity(box, argsFor(box.defaultAssets, "--full"), st);
    assert.ok(out.includes(`--only a-1 --assets ${box.defaultAssets}`));
    assert.ok(out.includes(`'--thread-harness=<harness>' --assets ${box.defaultAssets}`));

    // Direct unit check on `rawAssets`: `orch_plans.py:271` calls `realpath(ap)` before `expanduser(ap)`.
    // (End-to-end `tick --assets ~/...` separately hits pre-existing `tickScope` expansion in `tick-policy.ts:76`.)
    delete box.env.AGENT_ORCHESTRATION_ASSETS;
    const opts = recoveryOptions(
      { cwd: box.work, home: box.home, env: box.env },
      {
        flags: new Map([["--assets", "~/.config/agent-orchestration/assets.yaml"]]),
        positionals: [],
      },
    );
    assert.deepEqual(opts, { assets: box.defaultAssets, itemAssets: box.defaultAssets });
  }));
