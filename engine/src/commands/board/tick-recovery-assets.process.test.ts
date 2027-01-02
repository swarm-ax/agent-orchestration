// Differential Python-vs-TS tests for `orch tick` recovery commands with explicit
// `--assets` (including default-equivalent, relative, tilde, quoted/spaced, long wrapped,
// and non-ASCII paths) and `--repo`, matching `orch_tick.py` and `orch_plans.py` byte-for-byte.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { runTick } from "./entry.ts";

const root = new URL("../../../..", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const DAY = "2026-03-04T05:06:07Z";
const OLD = "2026-03-04T01:00:00Z";
const header = "| ID | Item | State | Needs owner | Threads | Thread harnesses |";
const rule = "| --- | --- | --- | --- | --- | --- |";
const row = (id: string, threads = "", harnesses = ""): string =>
  `| ${id} | ${id} title | in progress | no | ${threads} | ${harnesses} |`;
const plan = (owner: string, rows: string[]): string =>
  [
    "# plan",
    "",
    "## Current state",
    "",
    `- Owner thread: ${owner}`,
    "",
    "### Items",
    header,
    rule,
    ...rows,
    "",
  ].join("\n");
type Thread = Record<string, unknown>;
const thread = (id: string, outcome: string, extra: Thread = {}): Thread => ({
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

function makeBox(extraEnv: Record<string, string> = {}): Box {
  const dir = mkdtempSync(join(tmpdir(), "tick-recovery-assets-"));
  const home = join(dir, "home");
  const defaultAo = join(home, ".config/agent-orchestration");
  const stateDir = join(home, ".local/state/agent-orchestration");
  const work = join(dir, "work");
  mkdirSync(defaultAo, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(stateDir, "host-id"), "00000000000000000000000000000001\n");
  return {
    dir,
    home,
    work,
    defaultAssets: join(defaultAo, "assets.yaml"),
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      LANG: "C.UTF-8",
      TZ: "UTC",
      ...extraEnv,
    },
  };
}

function seedAssets(
  assetsPath: string,
  plans: Record<string, string>,
  threads: Thread[],
  work: string,
  listing?: Record<string, unknown>,
  snapshotName = "s.json",
): string {
  const plansDir = join(assetsPath, "..", "plans");
  mkdirSync(plansDir, { recursive: true });
  writeFileSync(assetsPath, "preferences: {}\n");
  for (const [slug, text] of Object.entries(plans)) {
    writeFileSync(join(plansDir, `${slug}.md`), text);
  }
  const snap = join(work, snapshotName);
  writeFileSync(snap, JSON.stringify({ threads, ...(listing ? { listing } : {}) }));
  return join(plansDir, ".conversations.tick.json");
}

function runParity(
  box: Box,
  args: readonly string[],
  statePath: string,
  assetsForEnv = box.defaultAssets,
  transformPy?: (stdout: string) => string,
) {
  rmSync(statePath, { force: true });
  const py = spawnSync("python3", [orch, "tick", ...args], {
    cwd: box.work,
    env: { ...box.env, _AO_HANDED_OFF: "1" },
    encoding: "utf8",
  });
  assert.equal(py.status, 0, `py stderr: ${py.stderr}\npy stdout: ${py.stdout}`);
  const pyState = readFileSync(statePath, "utf8");
  rmSync(statePath);

  const nat = runTick(args, {
    cwd: box.work,
    assetsPath: assetsForEnv,
    home: box.home,
    env: box.env,
  });
  assert.equal(nat.status, "handled", JSON.stringify(nat));
  assert.equal(nat.exitCode, py.status, `stderr: ${nat.stderr}\npy stderr: ${py.stderr}`);
  assert.equal(nat.stderr, py.stderr);
  assert.equal(nat.stdout, transformPy ? transformPy(py.stdout) : py.stdout);
  assert.equal(readFileSync(statePath, "utf8"), pyState);
  return nat.stdout;
}

await test("non-default --assets is emitted on exhaust, select, handoff, record (quota & failed)", () => {
  const box = makeBox();
  try {
    const customAssets = join(box.dir, "custom", "assets.yaml");
    const state = seedAssets(
      customAssets,
      { p: plan("owner-1", [row("a-1", "t-1"), row("a-2", "t-2")]) },
      [thread("t-1", "quota"), thread("t-2", "failed")],
      box.work,
    );
    const out = runParity(
      box,
      ["--assets", customAssets, "--full", "--snapshot", "s.json", "--now", DAY],
      state,
    );
    assert.ok(
      out.includes(`Exhaust: orch.py exhaust '<provider>' '<error>' --assets ${customAssets}`),
    );
    assert.ok(out.includes(`--ref a-1 --assets ${customAssets}`));
    assert.ok(out.includes(`--only a-1 --assets ${customAssets}`));
    assert.ok(out.includes(`'--thread-harness=<harness>' --assets ${customAssets}`));
    assert.ok(out.includes(`--ref a-2 --assets ${customAssets}`));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("explicit --assets matching default emits --assets on exhaust/select only, not item", () => {
  const box = makeBox();
  try {
    const state = seedAssets(
      box.defaultAssets,
      { p: plan("owner-1", [row("a-1", "t-1"), row("a-2")]) },
      [thread("t-1", "failed")],
      box.work,
    );
    const out = runParity(
      box,
      ["--assets", box.defaultAssets, "--full", "--snapshot", "s.json", "--now", DAY],
      state,
    );
    assert.ok(
      out.includes(`Exhaust: orch.py exhaust '<provider>' '<error>' --assets ${box.defaultAssets}`),
    );
    assert.ok(out.includes(`--ref a-1 --assets ${box.defaultAssets}`));
    assert.ok(!out.includes(`--only a-1 --assets`));
    assert.ok(!out.includes(`'--thread-harness=<harness>' --assets`));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("explicit --assets symlinked to AGENT_ORCHESTRATION_ASSETS omits --assets on item only", () => {
  const box = makeBox();
  try {
    const realAssets = join(box.dir, "real-ao", "assets.yaml");
    const linkDir = join(box.dir, "link-ao");
    const state = seedAssets(
      realAssets,
      { p: plan("owner-1", [row("a-1", "t-1")]) },
      [thread("t-1", "quota")],
      box.work,
    );
    symlinkSync(join(box.dir, "real-ao"), linkDir);
    const linkAssets = join(linkDir, "assets.yaml");
    box.env.AGENT_ORCHESTRATION_ASSETS = realAssets;
    const out = runParity(
      box,
      ["--assets", linkAssets, "--full", "--snapshot", "s.json", "--now", DAY],
      state,
      realAssets,
    );
    assert.ok(
      out.includes(`Exhaust: orch.py exhaust '<provider>' '<error>' --assets ${linkAssets}`),
    );
    assert.ok(!out.includes(`--only a-1 --assets`));
    assert.ok(!out.includes(`'--thread-harness=<harness>' --assets`));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("relative and abs --assets with spaces and quotes match Python byte-for-byte", () => {
  const box = makeBox();
  try {
    const dirName = "my ao's config";
    const absAssets = join(box.home, dirName, "assets.yaml");
    const state = seedAssets(
      absAssets,
      { p: plan("owner-1", [row("a-1", "t-1"), row("a-2"), row("a-3", "t-3")]) },
      [thread("t-1", "failed"), thread("t-3", "completed")],
      box.work,
    );
    const out = runParity(
      box,
      ["--assets", absAssets, "--full", "--snapshot", "s.json", "--now", DAY],
      state,
    );
    assert.ok(out.includes(`'${absAssets.replaceAll("'", `'"'"'`)}'`));

    const relBox = { ...box, work: box.dir };
    const snapInDir = join(box.dir, "s.json");
    writeFileSync(snapInDir, readFileSync(join(box.work, "s.json")));
    const relOut = runParity(
      relBox,
      ["--assets", `home/${dirName}/assets.yaml`, "--full", "--snapshot", "s.json", "--now", DAY],
      state,
    );
    assert.equal(relOut, out);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("no-thread, finished-unreported, not open, and self-assigned emit --assets and --repo on item", () => {
  const box = makeBox();
  try {
    const customAssets = join(box.dir, "custom", "assets.yaml");
    const repoDir = join(box.dir, "my repo");
    mkdirSync(repoDir, { recursive: true });
    const snap = join(repoDir, "s.json");
    const state = seedAssets(
      customAssets,
      {
        p: plan("owner-1", [
          row("a-1"),
          row("a-2", "t-2"),
          row("a-3", "t-3", '{"t-3": "t3"}'),
          row("a-4", "owner-1"),
        ]),
      },
      [thread("t-2", "completed"), thread("owner-1", "completed")],
      repoDir,
      { coverage: "open", harness: "t3" },
    );
    const repoBox = { ...box, work: repoDir };
    const out = runParity(
      repoBox,
      ["--assets", customAssets, "--repo", repoDir, "--full", "--snapshot", snap, "--now", DAY],
      state,
      box.defaultAssets,
      (stdout) =>
        stdout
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
    const suffix = `--assets ${customAssets} --repo '${repoDir}'`;
    assert.ok(out.includes(`'--thread-harness=<harness>' ${suffix}`));
    assert.ok(out.includes(`--state '<state>' ${suffix}`));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("quota/failed with --assets and --repo emits --repo on item only, not exhaust/select", () => {
  const box = makeBox();
  try {
    const customAssets = join(box.dir, "custom", "assets.yaml");
    const repoDir = box.work;
    const state = seedAssets(
      customAssets,
      { p: plan("owner-1", [row("a-1", "t-1")]) },
      [thread("t-1", "quota")],
      box.work,
    );
    const out = runParity(
      box,
      ["--assets", customAssets, "--repo", repoDir, "--full", "--snapshot", "s.json", "--now", DAY],
      state,
    );
    assert.ok(
      out.includes(`Exhaust: orch.py exhaust '<provider>' '<error>' --assets ${customAssets}\n`),
    );
    assert.ok(out.includes(`--ref a-1 --assets ${customAssets}\n`));
    assert.ok(out.includes(`--only a-1 --assets ${customAssets} --repo ${repoDir}`));
    assert.ok(
      out.includes(`'--thread-harness=<harness>' --assets ${customAssets} --repo ${repoDir}`),
    );
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("codex recovery and long wrapped/--full lines match Python byte-for-byte", () => {
  const box = makeBox();
  try {
    const longSegment = "segment-".repeat(25);
    const customAssets = join(box.dir, longSegment, "assets.yaml");
    const repoDir = box.work;
    const state = seedAssets(
      customAssets,
      { p: plan("owner-1", [row("a-1", "t-1"), row("a-2", "t-2")]) },
      [thread("t-1", "failed"), thread("t-2", "unknown")],
      box.work,
      { harness: "codex" },
    );
    const wrapped = runParity(
      box,
      ["--assets", customAssets, "--repo", repoDir, "--snapshot", "s.json", "--now", DAY],
      state,
    );
    assert.ok(wrapped.includes(" \\\n  "));

    const full = runParity(
      box,
      ["--assets", customAssets, "--repo", repoDir, "--full", "--snapshot", "s.json", "--now", DAY],
      state,
    );
    assert.ok(!full.includes(" \\\n  "));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("non-ASCII --assets and --repo paths defer conservatively before taking the lock", () => {
  const box = makeBox();
  try {
    const nonAscii = join(box.dir, "caf\u00e9", "assets.yaml");
    seedAssets(
      nonAscii,
      { p: plan("owner-1", [row("a-1", "t-1")]) },
      [thread("t-1", "failed")],
      box.work,
    );
    const natAssets = runTick(["--assets", nonAscii, "--snapshot", "s.json", "--now", DAY], {
      cwd: box.work,
      assetsPath: box.defaultAssets,
      home: box.home,
      env: box.env,
    });
    assert.equal(natAssets.status, "defer");
    assert.equal(natAssets.reason, "recovery text needs Python");

    const customAssets = join(box.dir, "ascii", "assets.yaml");
    const nonAsciiRepo = join(box.dir, "r\u00e9po");
    mkdirSync(nonAsciiRepo, { recursive: true });
    seedAssets(
      customAssets,
      { p: plan("owner-1", [row("a-1", "t-1")]) },
      [thread("t-1", "failed")],
      nonAsciiRepo,
    );
    const natRepo = runTick(
      ["--assets", customAssets, "--repo", nonAsciiRepo, "--snapshot", "s.json", "--now", DAY],
      {
        cwd: nonAsciiRepo,
        assetsPath: box.defaultAssets,
        home: box.home,
        env: box.env,
      },
    );
    assert.equal(natRepo.status, "defer");
    assert.equal(natRepo.reason, "recovery text needs Python");
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("F1: dangling symlink at default assets path matches Python (including cancelled under AO_ALLOW_PYTHON=0)", () => {
  const box = makeBox();
  try {
    const missing = join(box.dir, "missing.yaml");
    symlinkSync(missing, box.defaultAssets);
    const customAssets = join(box.dir, "custom", "assets.yaml");
    const state = seedAssets(
      customAssets,
      { p: plan("owner-1", [row("a-1", "t-1"), row("a-2", "t-2")]) },
      [thread("t-1", "failed"), thread("t-2", "cancelled")],
      box.work,
    );
    box.env.AO_ALLOW_PYTHON = "0";
    const out = runParity(
      box,
      ["--assets", customAssets, "--full", "--snapshot", "s.json", "--now", DAY],
      state,
      box.defaultAssets,
    );
    assert.ok(out.includes(`--only a-1 --assets ${customAssets}`));
    assert.ok(out.includes(`cancelled for p/a-2`));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("F2: symlink before '..' in AGENT_ORCHESTRATION_ASSETS matches Python os.path.realpath", () => {
  const box = makeBox();
  try {
    const configDir = join(box.dir, "config");
    const nestedDir = join(configDir, "nested");
    mkdirSync(nestedDir, { recursive: true });
    const linkDir = join(box.dir, "link");
    symlinkSync(nestedDir, linkDir);
    const configAssets = join(configDir, "assets.yaml");
    const rootAssets = join(box.dir, "assets.yaml");
    const stateConfig = seedAssets(
      configAssets,
      { p: plan("owner-1", [row("a-1", "t-1")]) },
      [thread("t-1", "failed")],
      box.work,
    );
    const stateRoot = seedAssets(
      rootAssets,
      { p: plan("owner-1", [row("a-1", "t-1")]) },
      [thread("t-1", "failed")],
      box.work,
    );
    box.env.AGENT_ORCHESTRATION_ASSETS = `${linkDir}/../assets.yaml`;

    // `link/../assets.yaml` resolves to `config/assets.yaml`, so item commands omit `--assets`.
    const sameOut = runParity(
      box,
      ["--assets", configAssets, "--full", "--snapshot", "s.json", "--now", DAY],
      stateConfig,
      box.defaultAssets,
    );
    assert.ok(!sameOut.includes(`--only a-1 --assets`));

    // `box.dir/assets.yaml` is a distinct file, so item commands must emit `--assets`.
    const diffOut = runParity(
      box,
      ["--assets", rootAssets, "--full", "--snapshot", "s.json", "--now", DAY],
      stateRoot,
      box.defaultAssets,
    );
    assert.ok(diffOut.includes(`--only a-1 --assets ${rootAssets}`));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("F3: recoveryOptions is resolved once before the claim lock is taken", async () => {
  const box = makeBox();
  try {
    const customAssets = join(box.dir, "custom", "assets.yaml");
    const state = seedAssets(
      customAssets,
      { p: plan("owner-1", [row("a-1", "t-1")]) },
      [thread("t-1", "failed")],
      box.work,
    );
    const lockPath = state + ".lock.sqlite";
    const swapper = [
      "import os, sys, time",
      `sys.path.insert(0, ${JSON.stringify(join(root, "skills/agent-orchestration/scripts"))})`,
      "import orch_ledger",
      "with orch_ledger._sqlite_lock(sys.argv[1]):",
      "    print('held', flush=True)",
      "    time.sleep(0.5)",
      "    if os.path.lexists(sys.argv[2]): os.unlink(sys.argv[2])",
      "    os.symlink(sys.argv[3], sys.argv[2])",
      "    time.sleep(0.3)",
    ].join("\n");
    const child = spawn(
      "python3",
      ["-B", "-c", swapper, lockPath, box.defaultAssets, customAssets],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    try {
      await new Promise((done) => child.stdout.once("data", done));
      const nat = runTick(
        ["--assets", customAssets, "--full", "--snapshot", "s.json", "--now", DAY],
        { cwd: box.work, assetsPath: box.defaultAssets, home: box.home, env: box.env },
      );
      assert.equal(nat.status, "handled", JSON.stringify(nat));
      assert.equal(nat.exitCode, 0);
      // Pre-lock defaultAssets did not point to customAssets, so item commands keep `--assets`.
      assert.ok(nat.stdout.includes(`--only a-1 --assets ${customAssets}`));
    } finally {
      child.kill();
    }
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("F1 (EACCES): unreadable parent in AGENT_ORCHESTRATION_ASSETS matches Python realpath(strict=False)", () => {
  const box = makeBox();
  const noAccess = join(box.dir, "noaccess");
  try {
    mkdirSync(noAccess, { mode: 0o000 });
    const customAssets = join(box.dir, "custom", "assets.yaml");
    const state = seedAssets(
      customAssets,
      { p: plan("owner-1", [row("a-1", "t-1")]) },
      [thread("t-1", "failed")],
      box.work,
    );
    box.env.AGENT_ORCHESTRATION_ASSETS = `${noAccess}/sub/../assets.yaml`;
    const out = runParity(
      box,
      ["--assets", customAssets, "--full", "--snapshot", "s.json", "--now", DAY],
      state,
      box.defaultAssets,
    );
    assert.ok(out.includes(`--only a-1 --assets ${customAssets}`));
  } finally {
    chmodSync(noAccess, 0o755);
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("F5: symlink loop loop-a -> loop-b -> loop-a with loop-a/../assets.yaml matches Python", () => {
  const box = makeBox();
  try {
    const loopA = join(box.dir, "loop-a");
    const loopB = join(box.dir, "loop-b");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    const rootAssets = join(box.dir, "assets.yaml");
    const state = seedAssets(
      rootAssets,
      { p: plan("owner-1", [row("a-1", "t-1")]) },
      [thread("t-1", "failed")],
      box.work,
    );
    box.env.AGENT_ORCHESTRATION_ASSETS = `${loopA}/../assets.yaml`;
    const out = runParity(
      box,
      ["--assets", rootAssets, "--full", "--snapshot", "s.json", "--now", DAY],
      state,
      box.defaultAssets,
    );
    assert.ok(!out.includes(`--only a-1 --assets`));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("F6: invalid UTF-8 symlink target defers instead of colliding with literal U+FFFD", () => {
  const box = makeBox();
  try {
    const customAssets = join(box.dir, "custom", "assets.yaml");
    seedAssets(
      customAssets,
      { p: plan("owner-1", [row("a-1", "t-1")]) },
      [thread("t-1", "failed")],
      box.work,
    );
    const badLink = join(box.dir, "bad-utf8");
    const pyLink = spawnSync(
      "python3",
      ["-c", "import os, sys; os.symlink(b'\\xff', sys.argv[1])", badLink],
      { encoding: "utf8" },
    );
    assert.equal(pyLink.status, 0, pyLink.stderr);
    box.env.AGENT_ORCHESTRATION_ASSETS = `${badLink}/../assets.yaml`;
    const nat = runTick(
      ["--assets", customAssets, "--full", "--snapshot", "s.json", "--now", DAY],
      { cwd: box.work, assetsPath: box.defaultAssets, home: box.home, env: box.env },
    );
    assert.equal(nat.status, "defer");
    assert.equal(nat.reason, "path cannot be resolved");
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});
