import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { dispatchSliceC } from "../../slice-router/slice-c.ts";

const cli = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");

export function fixture(run: (f: ReturnType<typeof setup>) => void, repoSuffix = ""): void {
  const dir = mkdtempSync(join(tmpdir(), "worktrees-"));
  try {
    run(setup(dir, repoSuffix));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
function setup(dir: string, repoSuffix: string) {
  const createdSec = Math.floor(Date.now() / 1000);
  const repo = join(dir, "repo" + repoSuffix),
    assets = join(dir, "assets.yaml"),
    calls = join(dir, "calls");
  mkdirSync(repo);
  const env = {
    HOME: dir,
    PATH: dir + ":" + process.env.PATH,
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_PYTHON_CLI: cli,
    _AO_HANDED_OFF: "1",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      env: { ...env, PATH: process.env.PATH },
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "start",
  );
  git("update-ref", "refs/remotes/test/main", "HEAD");
  const tree = join(dir, "a !ñ");
  const add = (branch?: string) =>
    git("worktree", "add", ...(branch !== undefined ? ["-b", branch] : ["--detach"]), tree, "HEAD");
  const prefs = (text: string) =>
    writeFileSync(assets, "preferences:\n  worktrees:\n    " + text + "\n");
  prefs("min_idle_hours: 0");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
echo "$@" >> "$HOME/calls"
if [ "$1" = repo ]; then echo '{"nameWithOwner":"O/R"}'; exit; fi
state=MERGED
if [ -f "$HOME/change" ] && [ "$(wc -l < "$HOME/calls")" -gt 2 ]; then state=OPEN; fi
echo '[{"state":"'$state'","headRefOid":"${git("rev-parse", "HEAD")}","headRefName":"topic","headRepositoryOwner":{"login":"o"},"headRepository":{"name":"r"}}]'
`,
    { mode: 0o700 },
  );
  function native(args: readonly string[], cwd = repo, extra: Record<string, string> = {}) {
    return dispatchSliceC("worktrees", args, {
      cwd,
      route: {
        assets: { preferences: { runtime: { engine: "ts" } } },
        env: { ...env, ...extra },
        nodeAvailable: true,
        nativeAvailable: false,
      },
    });
  }
  function effects(cacheDir = dir, window?: { beforeSec: number; afterSec: number }) {
    const file = readdirSync(cacheDir).find(
      (name) => name.startsWith(".worktrees-") && lstatSync(join(cacheDir, name)).isFile(),
    );
    assert.ok(!readdirSync(cacheDir).some((name) => name.startsWith(".orch-")));
    let data: string | undefined;
    if (file !== undefined) {
      const path = join(cacheDir, file);
      const raw = readFileSync(path, "utf8");
      const stamp = pythonRegex(String.raw`"at":([0-9]+(?:\.[0-9]+)?),`).exec(raw)?.[1];
      assert.equal(lstatSync(path).mode & 0o777, 0o600);
      const at = Number(stamp);
      assert.ok(Number.isFinite(at));
      const minAt = (window?.beforeSec ?? createdSec) - 1;
      const maxAt = (window?.afterSec ?? Math.ceil(Date.now() / 1000)) + 1;
      assert.ok(at >= minAt && at <= maxAt);
      data = raw.replace('"at":' + stamp + ",", '"at":<time>,');
      rmSync(join(cacheDir, file));
    }
    const trace = existsSync(calls) ? readFileSync(calls, "utf8") : "";
    rmSync(calls, { force: true });
    return {
      file,
      data,
      trace,
      exists: existsSync(tree),
      list: git("worktree", "list", "--porcelain"),
    };
  }
  function compare(args: string[], cwd = repo, before = () => {}, cacheDir = dir) {
    before();
    const beforeOracleSec = Math.floor(Date.now() / 1000);
    const oracle = spawnSync("python3", [cli, "worktrees", ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
    const afterOracleSec = Math.ceil(Date.now() / 1000);
    const expected = effects(cacheDir, { beforeSec: beforeOracleSec, afterSec: afterOracleSec });
    before();
    const beforeNativeSec = Math.floor(Date.now() / 1000);
    const actual = native(args, cwd);
    const afterNativeSec = Math.ceil(Date.now() / 1000);
    assert.deepEqual(actual, {
      status: "handled",
      exitCode: oracle.status,
      stdout: oracle.stdout,
      stderr: oracle.stderr,
    });
    assert.deepEqual(
      effects(cacheDir, { beforeSec: beforeNativeSec, afterSec: afterNativeSec }),
      expected,
    );
    const binary = process.env.AO_WORKTREES_BINARY;
    if (binary !== undefined) {
      before();
      const stub = join(dir, "stub.py");
      if (!existsSync(stub)) writeFileSync(stub, "import sys; sys.exit(97)\n");
      const beforeBinSec = Math.floor(Date.now() / 1000);
      const result = spawnSync(binary, ["worktrees", ...args], {
        cwd,
        env: { ...env, AO_ENGINE: "ts", AO_PYTHON_CLI: stub },
        encoding: "utf8",
        timeout: 15000,
      });
      const afterBinSec = Math.ceil(Date.now() / 1000);
      assert.deepEqual(
        [result.status, result.stdout, result.stderr],
        [oracle.status, oracle.stdout, oracle.stderr],
      );
      assert.deepEqual(
        effects(cacheDir, { beforeSec: beforeBinSec, afterSec: afterBinSec }),
        expected,
      );
    }
    return oracle.stdout;
  }
  return { cli, env, repo, dir, git, tree, add, prefs, native, compare, effects, assets };
}
