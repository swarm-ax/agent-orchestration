import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { runBoard, runTick } from "./entry.ts";
import { readWorktreeAdvisory } from "./worktree-summary.ts";

const scripts = new URL("../../../../skills/agent-orchestration/scripts/", import.meta.url)
  .pathname;
const PY_PROBE = [
  "import json, sys",
  "sys.path.insert(0, sys.argv[1])",
  "import orch_core, orch_worktrees",
  "assets_path = sys.argv[2]",
  "assets = orch_core._assets_at(assets_path)",
  "policy = orch_core._project_options(None)",
  "print(json.dumps(orch_worktrees.worktree_advisory(orch_core, None, assets, policy, assets_path)))",
].join("\n");
const tmpRoot =
  process.env.TMPDIR !== undefined && process.env.TMPDIR !== "" ? process.env.TMPDIR : "/tmp";

function initRepo(dir: string, env: NodeJS.ProcessEnv): string {
  mkdirSync(dir, { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q", dir], { env }).status, 0);
  const common = realpathSync(join(dir, ".git"));
  return createHash("sha256").update(common).digest("hex");
}

/** The engine names `orch worktrees`; the unchanged Python reader still names `orch.py`. */
const engineNamed = (text: string) => text.replaceAll("orch.py worktrees", "orch worktrees");

function pathKey(path: string): string {
  return createHash("sha256").update(path).digest("hex").slice(0, 16);
}

function pyAdvisory(cwd: string, assetsPath: string, env: NodeJS.ProcessEnv): string | undefined {
  const out = spawnSync("python3", ["-I", "-c", PY_PROBE, scripts, assetsPath], {
    cwd,
    env,
    encoding: "utf8",
  });
  assert.equal(out.status, 0, out.stderr);
  const parsed = JSON.parse(engineNamed(out.stdout)) as string | null;
  return parsed ?? undefined;
}

function makeEligible(count: number, extra: string[] = []): string[] {
  const items = extra.slice(0, count);
  while (items.length < count) items.push(String(items.length).padStart(16, "0"));
  return items;
}

function summaryPayload(identity: string, fields: Record<string, unknown> = {}): string {
  const now = Date.now() / 1000;
  return (
    JSON.stringify({
      repo: identity,
      at: now - 10,
      min_idle_hours: 24,
      count: 21,
      eligible: makeEligible(21),
      ...fields,
    }) + "\n"
  );
}

function writeSummary(home: string, identity: string, body: string, mode = 0o600): string {
  const path = join(home, `.worktrees-${identity}.json`);
  writeFileSync(path, body, { mode });
  chmodSync(path, mode);
  return path;
}

await test("worktree summary: mode 0300 assets folder still reads summary", () => {
  if (process.getuid?.() === 0) return;
  const box = mkdtempSync(join(tmpRoot, "wt-0300-"));
  const home = join(box, "home");
  try {
    const work = join(box, "work");
    mkdirSync(home, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      LANG: "C.UTF-8",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const id = initRepo(work, env);
    const assetsPath = join(home, "assets.yaml");
    writeFileSync(assetsPath, "providers: []\n");
    writeSummary(home, id, summaryPayload(id));
    chmodSync(home, 0o300);
    const actual = readWorktreeAdvisory({ cwd: work, assetsPath, env });
    const expected = pyAdvisory(work, assetsPath, env);
    assert.equal(actual, expected);
    assert.equal(
      actual,
      "21 worktrees can be retired; from the repository checkout run orch worktrees --retire",
    );
  } finally {
    chmodSync(home, 0o700);
    rmSync(box, { recursive: true, force: true });
  }
});

await test("worktree summary: subfolder of eligible worktree decrements count", () => {
  const box = mkdtempSync(join(tmpRoot, "wt-sub-"));
  try {
    const home = join(box, "home");
    const work = join(box, "work");
    const sub = join(work, "sub", "deep");
    mkdirSync(home, { recursive: true });
    mkdirSync(sub, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      LANG: "C.UTF-8",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const id = initRepo(work, env);
    const assetsPath = join(home, "assets.yaml");
    writeFileSync(assetsPath, "providers: []\n");
    writeSummary(
      home,
      id,
      summaryPayload(id, { count: 21, eligible: makeEligible(21, [pathKey(realpathSync(work))]) }),
    );
    const actual = readWorktreeAdvisory({ cwd: sub, assetsPath, env });
    const expected = pyAdvisory(sub, assetsPath, env);
    assert.equal(actual, expected);
    assert.equal(actual, undefined);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

await test("worktree summary: one-hour TTL boundary uses now strictly", () => {
  const box = mkdtempSync(join(tmpRoot, "wt-ttl-"));
  try {
    const home = join(box, "home");
    const work = join(box, "work");
    mkdirSync(home, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      LANG: "C.UTF-8",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const id = initRepo(work, env);
    const assetsPath = join(home, "assets.yaml");
    writeFileSync(assetsPath, "providers: []\n");
    const now = 2_000_000_000;
    const retireMsg =
      "21 worktrees can be retired; from the repository checkout run orch worktrees --retire";
    const refreshMsg =
      "refresh worktree eligibility from the repository checkout with orch worktrees";
    for (const [age, expected] of [
      [-1, refreshMsg],
      [0, retireMsg],
      [3599, retireMsg],
      [3600, refreshMsg],
      [3690, refreshMsg],
    ] as const) {
      writeSummary(home, id, summaryPayload(id, { at: now - age }));
      assert.equal(readWorktreeAdvisory({ cwd: work, assetsPath, env, now }), expected);
    }
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

await test("worktree summary: git timeout at 2 seconds returns undefined", () => {
  const box = mkdtempSync(join(tmpRoot, "wt-timeout-"));
  try {
    const home = join(box, "home");
    const work = join(box, "work");
    const bin = join(box, "bin");
    mkdirSync(home, { recursive: true });
    mkdirSync(bin, { recursive: true });
    const realEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      LANG: "C.UTF-8",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const id = initRepo(work, realEnv);
    const assetsPath = join(home, "assets.yaml");
    writeFileSync(assetsPath, "providers: []\n");
    writeSummary(home, id, summaryPayload(id));
    const fakeGit = join(bin, "git");
    writeFileSync(
      fakeGit,
      `#!/bin/sh\nsleep 5\nexec env PATH="${process.env.PATH ?? ""}" git "$@"\n`,
      {
        mode: 0o755,
      },
    );
    chmodSync(fakeGit, 0o755);
    const slowEnv: NodeJS.ProcessEnv = { ...realEnv, PATH: `${bin}:${process.env.PATH ?? ""}` };
    assert.equal(readWorktreeAdvisory({ cwd: work, assetsPath, env: slowEnv }), undefined);
    assert.equal(pyAdvisory(work, assetsPath, slowEnv), undefined);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

await test("board defers on Worktrees policy override when summary exists", () => {
  const box = mkdtempSync(join(tmpRoot, "wt-policy-"));
  try {
    const home = join(box, "home");
    const work = join(box, "work");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(work, ".agents"), { recursive: true });
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      LANG: "C.UTF-8",
      TZ: process.env.TZ,
    };
    const id = initRepo(work, { ...env, GIT_CONFIG_NOSYSTEM: "1" });
    const assetsPath = join(home, "assets.yaml");
    writeFileSync(assetsPath, "providers: []\n");
    writeFileSync(join(work, ".agents/orchestration.md"), "# Policy\n\n- Worktrees: {}\n");
    writeSummary(home, id, summaryPayload(id));
    const actual = runBoard(["--now", "2026-03-04T05:06:07+00:00"], {
      cwd: work,
      assetsPath,
      home,
      env,
    });
    assert.deepEqual(actual, {
      status: "defer",
      reason: "repository policy overrides worktree options",
    });
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

await test("tick and board emit worktree summary notes identically to Python", () => {
  const box = mkdtempSync(join(tmpRoot, "wt-e2e-"));
  try {
    const home = join(box, "home");
    const work = join(box, "work");
    const plans = join(home, "plans");
    mkdirSync(plans, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      LANG: "C.UTF-8",
      TZ: process.env.TZ,
    };
    const id = initRepo(work, { ...env, GIT_CONFIG_NOSYSTEM: "1" });
    const assetsPath = join(home, "assets.yaml");
    writeFileSync(assetsPath, "providers: []\n");
    writeFileSync(
      join(plans, "p.md"),
      "# p\n\n## Current state\n\n- Owner thread: owner-1\n\n### Items\n| ID | Item | State | Needs owner | Threads |\n| --- | --- | --- | --- | --- |\n| a-1 | t | in progress | no | t-1 |\n",
    );
    writeFileSync(join(work, "s.json"), JSON.stringify({ threads: [] }));
    writeSummary(home, id, summaryPayload(id));
    const orch = join(scripts, "orch.py");
    const tickArgs = ["--snapshot", "s.json", "--now", "2026-03-04T05:06:07Z"];
    const tickActual = runTick(tickArgs, { cwd: work, assetsPath, home, env });
    const tickPy = spawnSync("python3", ["-I", orch, "tick", ...tickArgs], {
      cwd: work,
      encoding: "utf8",
      env: {
        ...env,
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_LAUNCHER_PID: String(process.pid),
      },
    });
    assert.equal(tickActual.status, "handled", JSON.stringify(tickActual));
    assert.equal(tickActual.stdout, engineNamed(tickPy.stdout));
    assert.equal(tickActual.stderr, tickPy.stderr);
    assert.equal(tickActual.exitCode, tickPy.status);

    const boardArgs = ["--now", "2026-03-04T05:06:07+00:00"];
    const boardActual = runBoard(boardArgs, { cwd: work, assetsPath, home, env });
    const boardPy = spawnSync("python3", ["-I", orch, "board", ...boardArgs], {
      cwd: work,
      encoding: "utf8",
      env: {
        ...env,
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        _AO_LAUNCHER_PID: String(process.pid),
      },
    });
    assert.equal(boardActual.status, "handled", JSON.stringify(boardActual));
    assert.equal(boardActual.stdout, engineNamed(boardPy.stdout));
    assert.equal(boardActual.stderr, boardPy.stderr);
    assert.equal(boardActual.exitCode, boardPy.status);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});
