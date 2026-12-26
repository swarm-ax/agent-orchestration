import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { dispatchSliceC } from "../../slice-router/slice-c.ts";

const cli = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");

function fixture(run: (f: ReturnType<typeof setup>) => void, repoSuffix = "") {
  const dir = mkdtempSync(join(tmpdir(), "worktrees-"));
  try {
    run(setup(dir, repoSuffix));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
function setup(dir: string, repoSuffix: string) {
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
    execFileSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: "pipe" }).trim();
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
  function effects(cacheDir = dir) {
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
      assert.ok(Math.abs(Date.now() / 1000 - Number(stamp)) < 30);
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
    const oracle = spawnSync("python3", [cli, "worktrees", ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
    const expected = effects(cacheDir);
    before();
    const actual = native(args, cwd);
    assert.deepEqual(actual, {
      status: "handled",
      exitCode: oracle.status,
      stdout: oracle.stdout,
      stderr: oracle.stderr,
    });
    assert.deepEqual(effects(cacheDir), expected);
    const binary = process.env.AO_WORKTREES_BINARY;
    if (binary !== undefined) {
      before();
      const stub = join(dir, "stub.py");
      if (!existsSync(stub)) writeFileSync(stub, "import sys; sys.exit(97)\n");
      const result = spawnSync(binary, ["worktrees", ...args], {
        cwd,
        env: { ...env, AO_ENGINE: "ts", AO_PYTHON_CLI: stub },
        encoding: "utf8",
        timeout: 15000,
      });
      assert.deepEqual(
        [result.status, result.stdout, result.stderr],
        [oracle.status, oracle.stdout, oracle.stderr],
      );
      assert.deepEqual(effects(cacheDir), expected);
    }
    return oracle.stdout;
  }
  return { repo, dir, git, tree, add, prefs, native, compare, effects, assets };
}
void test("worktrees mirrors protected, dirty, nested, recent and detached eligibility and summary", () =>
  fixture(({ repo, add, tree, compare, prefs, git }) => {
    add();
    assert.ok(compare([]).includes("retire a%20%21%C3%B1"));
    assert.ok(
      compare(["--repo-dir", repo], tree).includes("protected\nkeep a%20%21%C3%B1 protected"),
    );
    prefs("min_idle_hours: 24");
    assert.ok(compare(["--repo", repo]).includes("recent"));
    writeFileSync(join(tree, "new"), "dirty");
    assert.ok(compare([]).includes("dirty"));
    rmSync(join(tree, "new"));
    prefs("min_idle_hours: 0");
    mkdirSync(join(tree, "inner"));
    mkdirSync(join(tree, "inner", ".git"));
    assert.ok(compare([]).includes("nested"));
    rmSync(join(tree, "inner"), { recursive: true });
    git("worktree", "lock", tree);
    assert.ok(compare([]).includes("keep a%20%21%C3%B1 protected"));
    git("worktree", "unlock", tree);
    assert.ok(compare([]).includes("retire a"));
    assert.ok(existsSync(tree));
  }));
void test("branch filtering and explicit GitHub evidence", () =>
  fixture(({ dir, add, tree, compare, prefs }) => {
    add("topic");
    const args = ["--branch", "topic", "--adapter", "github", "--full"];
    assert.ok(compare(["--branch", "topic"]).includes("unknown-pr"));
    prefs("retire: off");
    assert.ok(compare(args).includes("recent"));
    prefs("min_idle_hours: 0");
    writeFileSync(join(dir, "change"), "");
    assert.ok(compare(args).includes("retire a"));
    rmSync(join(dir, "change"));
    assert.ok(compare(args).includes("retire a"));
    assert.ok(existsSync(tree));
  }));
void test("refusals before adapter, summary or removal", () =>
  fixture(({ add, effects, native, repo, assets }) => {
    add("topic");
    const before = effects();
    function refuses(extra: string[], reason: string) {
      const args = Object.freeze(["--adapter", "github", ...extra]);
      assert.deepEqual(native(args), { status: "defer", reason });
      assert.deepEqual(effects(), before);
    }
    assert.deepEqual(native(["--adapter", "github"], repo, { GIT_DIR: repo }), {
      status: "defer",
      reason: "worktrees git environment needs Python",
    });
    assert.deepEqual(effects(), before);
    refuses(["--adapter", "other"], "worktrees arguments need Python");
    refuses(["extra"], "worktrees arguments need Python");
    refuses(["--repo-dir", "gone"], "worktrees path needs Python");
    writeFileSync(join(repo, "AGENTS.md"), "## Orchestration\n- Worktrees: retire=off\n");
    refuses([], "worktrees policy needs Python");
    rmSync(join(repo, "AGENTS.md"));
    writeFileSync(assets, "preferences:\n  worktrees:\n    min_idle_hours: 0.0\n");
    refuses([], "worktrees preferences need Python");
  }));

void test("carriage returns in worktree paths defer before effects", () =>
  fixture(({ git, dir, effects, native }) => {
    git("worktree", "add", "--detach", join(dir, "a\rb"), "HEAD");
    const before = effects();
    assert.deepEqual(native([]), {
      status: "defer",
      reason: "worktrees encoding needs Python",
    });
    assert.deepEqual(effects(), before);
  }));
void test("unreachable HEAD, operation marker, submodule and local refs retain checkout", () =>
  fixture(({ git, tree, add, compare }) => {
    add();
    const dir = git("-C", tree, "rev-parse", "--absolute-git-dir");
    writeFileSync(join(dir, "BISECT_LOG"), "");
    assert.ok(compare([]).includes("in-progress"));
    rmSync(join(dir, "BISECT_LOG"));
    git("update-ref", "-d", "refs/remotes/test/main");
    assert.ok(compare([]).includes("unpushed"));
    git("update-ref", "refs/remotes/test/main", "HEAD");
    git(
      "-C",
      tree,
      "update-index",
      "--add",
      "--cacheinfo",
      "160000",
      git("rev-parse", "HEAD"),
      "sub",
    );
    assert.ok(compare([]).includes("submodule"));
  }));

void test("every retirement spelling defers before even probing Git", () =>
  fixture(({ dir, add, effects, native, repo }) => {
    add("topic");
    const before = effects();
    writeFileSync(join(dir, "git"), '#!/bin/sh\necho git >> "$HOME/calls"\nexit 93\n', {
      mode: 0o700,
    });
    for (const argv of [
      ["--retire"],
      ["--branch=topic", "--reti", "--adapter=github"],
      ["--retire", "--retire"],
      ["--retire=true"],
      ["--ret", "--repo-dir", "missing"],
    ])
      assert.deepEqual(native(Object.freeze(argv)), {
        status: "defer",
        reason: "worktrees retirement needs Python",
      });
    assert.ok(!existsSync(join(dir, "calls")));
    rmSync(join(dir, "git"));
    assert.deepEqual(effects(), before);
    assert.ok(existsSync(repo));
  }));

void test("a prunable checkout under a symlink still protects its resolved parent", () =>
  fixture(({ add, dir, tree, git, compare }) => {
    add();
    mkdirSync(join(dir, "old"));
    const child = join(dir, "old", "child");
    git("worktree", "add", "--detach", child, "HEAD");
    renameSync(child, join(dir, "moved"));
    rmSync(join(dir, "old"), { recursive: true });
    symlinkSync(tree, join(dir, "old"));
    assert.ok(compare([]).includes("keep a%20%21%C3%B1 nested"));
  }));

void test("a recent HEAD cannot mask a missing index", () =>
  fixture(({ add, tree, git, compare, prefs }) => {
    prefs("min_idle_hours: 24");
    add();
    rmSync(join(git("-C", tree, "rev-parse", "--absolute-git-dir"), "index"));
    assert.ok(compare([]).includes("unreadable"));
  }));

void test("summary follows the assets symlink but replaces a destination symlink under restrictive umask", () =>
  fixture(({ add, compare, dir, assets, repo }) => {
    add();
    const cache = join(dir, "cache");
    const target = join(dir, "untouched");
    const digest = createHash("sha256").update(join(repo, ".git")).digest("hex");
    const summary = join(cache, ".worktrees-" + digest + ".json");
    mkdirSync(cache);
    renameSync(assets, join(cache, "assets.yaml"));
    symlinkSync(join(cache, "assets.yaml"), assets);
    writeFileSync(target, "old");
    const prepare = () => symlinkSync(target, summary);
    const first = process.umask(0o200);
    try {
      compare([], repo, prepare, cache);
    } finally {
      process.umask(first);
    }
    assert.equal(readFileSync(target, "utf8"), "old");
    mkdirSync(summary);
    compare([], repo, () => {}, cache);
    assert.ok(lstatSync(summary).isDirectory());
    rmSync(summary, { recursive: true });
    chmodSync(cache, 0o500);
    try {
      compare([], repo, () => {}, cache);
    } finally {
      chmodSync(cache, 0o700);
    }
  }));

void test("asset paths and double BOM defer, with FIFO left unopened", () =>
  fixture(({ dir, assets, native, effects }) => {
    const before = effects();
    assert.deepEqual(native(["--assets", assets + "/"]), {
      status: "defer",
      reason: "worktrees path needs Python",
    });
    writeFileSync(assets, "\ufeff\ufeffpreferences: {worktrees: {min_idle_hours: 0}}");
    assert.deepEqual(native([]), { status: "defer", reason: "worktrees preferences need Python" });
    const fifo = join(dir, "fifo");
    execFileSync("mkfifo", [fifo]);
    assert.deepEqual(native(["--assets", fifo]), {
      status: "defer",
      reason: "worktrees preferences need Python",
    });
    assert.deepEqual(effects(), before);
  }));

void test("policy lookup preserves trailing BOM in the Git root", () =>
  fixture(({ repo, native, effects }) => {
    mkdirSync(join(repo, "sub"));
    writeFileSync(join(repo, "AGENTS.md"), '## Orchestration\n- Worktrees: {"retire":"off"}\n');
    const before = effects();
    assert.deepEqual(native(["--repo-dir", "./sub"]), {
      status: "defer",
      reason: "worktrees policy needs Python",
    });
    assert.deepEqual(effects(), before);
  }, "\ufeff"));

void test("index entries with non-UTF-8 names defer without adapter or cache", () =>
  fixture(({ repo, git, add, native, effects }) => {
    const name = Buffer.concat([Buffer.from(repo + "/file-"), Buffer.from([255])]);
    writeFileSync(name, "tracked");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "tracked");
    git("update-ref", "refs/remotes/test/main", "HEAD");
    add("topic");
    const before = effects();
    assert.deepEqual(native(["--branch", "topic", "--adapter", "github"]), {
      status: "defer",
      reason: "worktrees encoding needs Python",
    });
    assert.deepEqual(native([]), { status: "defer", reason: "worktrees encoding needs Python" });
    assert.deepEqual(effects(), before);
  }));

void test("summary retains the eligibility key when its final path component vanishes", () =>
  fixture(({ add, compare, dir, repo, tree }) => {
    add();
    const moved = join(dir, "moved");
    writeFileSync(
      join(dir, "git"),
      `#!/bin/sh
if [ "$3 $4 $5" = "rev-parse --path-format=absolute --git-common-dir" ]; then
  mv "$HOME/a !ñ" "$HOME/moved"
fi
PATH="${process.env.PATH}" exec git "$@"
`,
      { mode: 0o700 },
    );
    compare([], repo, () => {
      if (existsSync(moved)) renameSync(moved, tree);
    });
    assert.ok(existsSync(moved));
  }));

void test("unfiltered and duplicate branch adapter forms defer before calls", () =>
  fixture(({ dir, add, effects, git, native }) => {
    add("topic");
    git("worktree", "add", "--force", join(dir, "second"), "topic");
    const before = effects();
    for (const args of [
      ["--adapter", "github"],
      ["--adapter=github", "--branch=topic"],
    ])
      assert.deepEqual(native(args), {
        status: "defer",
        reason: "worktrees adapter needs a single branch checkout",
      });
    assert.deepEqual(effects(), before);
  }));

void test("F11: stepwise assets resolution follows symlinks before .. and protects lexical sentinel", () =>
  fixture(({ add, compare, dir, effects, native, repo }) => {
    add();
    const abc = join(dir, "abc");
    const dest = join(dir, "dest");
    mkdirSync(abc);
    mkdirSync(join(dest, "sub"), { recursive: true });
    symlinkSync("../dest/sub", join(abc, "link"));
    const missingLink = join(dir, "missinglink");
    symlinkSync("abc/link/../missing.yaml", missingLink);
    const digest = createHash("sha256").update(join(repo, ".git")).digest("hex");
    const sentinel = join(abc, ".worktrees-" + digest + ".json");
    writeFileSync(sentinel, "keep me");
    compare(["--assets", missingLink], repo, () => {}, dest);
    assert.equal(readFileSync(sentinel, "utf8"), "keep me");
    compare(["--assets", abc + "/link/../missing.yaml"], repo, () => {}, dest);
    assert.equal(readFileSync(sentinel, "utf8"), "keep me");
    // Common git dir via symlink alias writes only the resolved repo identity.
    const alias = join(dir, "repo-alias");
    symlinkSync(repo, alias);
    compare(["--repo", alias], dir);
    // Non-directory component, symlink loop, and inaccessible parent defer without writes.
    const reg = join(dir, "regfile");
    writeFileSync(reg, "x");
    const badNonDir = join(dir, "bad-nondir");
    symlinkSync("regfile/missing.yaml", badNonDir);
    const loop = join(dir, "asset-loop");
    symlinkSync("asset-loop", loop);
    const noacc = join(dir, "noacc");
    mkdirSync(noacc, { mode: 0o000 });
    try {
      for (const bad of [join(reg, "missing.yaml"), badNonDir, loop, join(noacc, "missing.yaml")]) {
        const res = native(["--assets", bad]);
        assert.equal(res.status, "defer");
      }
      assert.equal(effects(dest).file, undefined);
      assert.equal(effects(dir).file, undefined);
      assert.equal(readFileSync(sentinel, "utf8"), "keep me");
    } finally {
      chmodSync(noacc, 0o700);
    }
  }));

void test("F13: slow checkout root discovery defers instead of skipping repo policy and calling GitHub", () =>
  fixture(({ add, dir, effects, native, repo }) => {
    add("topic");
    mkdirSync(join(repo, "sub"));
    writeFileSync(
      join(repo, "AGENTS.md"),
      '## Orchestration\n- Worktrees: {"min_idle_hours":24}\n',
    );
    writeFileSync(
      join(dir, "gh"),
      `#!/bin/sh
echo "$@" >> "$HOME/calls"
if [ "$1" = repo ]; then echo '{"nameWithOwner":"O/R"}'; exit; fi
echo '[{"state":"OPEN","headRefOid":"deadbeef","headRefName":"topic","headRepositoryOwner":{"login":"o"},"headRepository":{"name":"r"}}]'
`,
      { mode: 0o700 },
    );
    writeFileSync(
      join(dir, "git"),
      `#!/bin/sh
if [ "$3 $4" = "rev-parse --show-toplevel" ]; then sleep 2.2; fi
PATH="${process.env.PATH}" exec git "$@"
`,
      { mode: 0o700 },
    );
    const before = effects();
    const res = native(["--adapter", "github", "--branch", "topic"], join(repo, "sub"));
    assert.deepEqual(res, { status: "defer", reason: "worktrees policy needs Python" });
    rmSync(join(dir, "git"));
    assert.deepEqual(effects(), before);
  }));

void test("F14: tracked circular symlink in worktree matches Python eligibility and summary", () =>
  fixture(({ add, compare, dir, git, repo }) => {
    symlinkSync("loop", join(repo, "loop"));
    git("add", "loop");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "loop");
    git("update-ref", "refs/remotes/test/main", "HEAD");
    add();
    assert.ok(compare([]).includes("retire a%20%21%C3%B1"));
    assert.ok(!existsSync(join(dir, "calls")));
  }));

void test("F15: adapter preserves valid U+FFFD in JSON and rejects invalid UTF-8 bytes", () =>
  fixture(({ add, compare, dir, git }) => {
    add("topic");
    const oid = git("rev-parse", "HEAD");
    const valid = join(dir, "gh-valid.json");
    writeFileSync(
      valid,
      JSON.stringify([
        {
          state: "OPEN",
          headRefOid: oid,
          headRefName: "topic",
          headRepositoryOwner: { login: "o" },
          headRepository: { name: "r" },
        },
        {
          state: "CLOSED",
          headRefOid: oid,
          headRefName: "other\ufffd",
          headRepositoryOwner: { login: "o" },
          headRepository: { name: "r" },
        },
      ]),
    );
    const invalid = join(dir, "gh-invalid.bin");
    writeFileSync(
      invalid,
      Buffer.concat([
        Buffer.from(
          '[{"state":"OPEN","headRefOid":"' +
            oid +
            '","headRefName":"topic","headRepositoryOwner":{"login":"o"},"headRepository":{"name":"r"}},{"headRefName":"bad',
        ),
        Buffer.from([0xff]),
        Buffer.from('"}]'),
      ]),
    );
    writeFileSync(
      join(dir, "gh"),
      `#!/bin/sh
echo "$@" >> "$HOME/calls"
if [ "$1" = repo ]; then echo '{"nameWithOwner":"O/R"}'; exit; fi
cat "$HOME/gh-payload"
`,
      { mode: 0o700 },
    );
    const args = ["--branch", "topic", "--adapter", "github"];
    assert.ok(
      compare(args, undefined, () =>
        writeFileSync(join(dir, "gh-payload"), readFileSync(valid)),
      ).includes("keep a%20%21%C3%B1 open-pr"),
    );
    assert.ok(
      compare(args, undefined, () =>
        writeFileSync(join(dir, "gh-payload"), readFileSync(invalid)),
      ).includes("keep a%20%21%C3%B1 unknown-pr"),
    );
  }));
