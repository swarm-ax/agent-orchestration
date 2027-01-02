// Red -> Green tests for retiring `runsDriver` in `cap-eligibility.ts` and `cap-cycle.ts`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { spawnUtf8Exec } from "../../core/entry.ts";
import { reviewGit, type Git } from "../review/entry.ts";
import { Defer } from "../review/report-text.ts";
import { afterRebase } from "./cap-cycle.ts";
import { authors } from "./cap-eligibility.ts";

type RC = Parameters<typeof authors>[0];

const REF = "github.com/org/demo#7";

function makeBox(t: TestContext) {
  const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "retire-runs-driver-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  const repo = join(root, "repo");
  const codexHome = join(home, ".codex");
  const claudeDir = join(home, ".claude");
  for (const dir of [home, tmp, repo, codexHome, claudeDir]) mkdirSync(dir, { recursive: true });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: claudeDir,
    TMPDIR: tmp,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const g = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { env, encoding: "utf8" }).trim();
  const commit = (files: Record<string, string>, msg = "edit") => {
    for (const [name, body] of Object.entries(files)) writeFileSync(join(repo, name), body);
    g("add", "--", ...Object.keys(files));
    g("commit", "-qm", msg);
    return g("rev-parse", "HEAD");
  };
  g("init", "-q", "-b", "main");
  const base = commit({ "README.md": "line1\nline2\nline3\n" }, "init");
  return { root, repo, env, g, commit, base };
}

function makeScript(dir: string, name: string, logPath: string, body: string): string {
  const script = join(dir, name);
  writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' '${name}' >> '${logPath}'\n${body}\n`, {
    mode: 0o755,
  });
  return script;
}

function countLog(logPath: string): number {
  return existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean).length : 0;
}

function makeRc(repo: string, env: Record<string, string>, wrapGit?: (g: Git) => Git): RC {
  const baseGit = reviewGit(spawnUtf8Exec, { cwd: repo, env, keepEnv: Object.keys(env) });
  const git = wrapGit ? wrapGit(baseGit) : baseGit;
  return {
    a: {},
    o: { env },
    exec: spawnUtf8Exec,
    git,
    entries: [],
    pre: { repoDir: repo },
    pol: { lp: { repo: "demo", ref: REF, aliases: new Map(), options: {} } },
  } as unknown as RC;
}

/** Create a 2-parent merge commit where both sides touch README.md (or disjoint for ordinary). */
function buildMergeHistory(box: ReturnType<typeof makeBox>, overlapping: boolean) {
  box.g("checkout", "-q", "-b", "feat", box.base);
  const oldHead = box.commit({ "README.md": "feature\nline2\nline3\n" }, "feat");
  box.g("checkout", "-q", "--detach", box.base);
  const newBase = overlapping
    ? box.commit({ "README.md": "line1\nline2\nupstream\n" }, "upstream")
    : box.commit({ "upstream.txt": "upstream\n" }, "upstream");
  box.g("checkout", "-q", "feat");
  box.g("merge", "-q", "--no-edit", newBase);
  const mergeSha = box.g("rev-parse", "HEAD");
  return { oldHead, newBase, mergeSha };
}

for (const kind of ["driver", "filter", "renormalize", "lfs"] as const) {
  void test(`cap-eligibility automaticMerge defers with 0 effects on ${kind}`, (t) => {
    const box = makeBox(t);
    const { oldHead, newBase, mergeSha } = buildMergeHistory(box, true);
    const log = join(box.root, `${kind}.log`);
    if (kind === "driver") {
      const drv = makeScript(
        box.root,
        "driver.sh",
        log,
        'exec git merge-file --union "$1" "$2" "$3"',
      );
      box.g("config", "merge.custom.driver", `'${drv}' %A %O %B`);
      box.g("config", "merge.default", "custom");
    } else if (kind === "filter") {
      const clean = makeScript(box.root, "clean.sh", log, "exec cat");
      const smudge = makeScript(box.root, "smudge.sh", log, "exec cat");
      box.g("config", "filter.custom.clean", `'${clean}'`);
      box.g("config", "filter.custom.smudge", `'${smudge}'`);
      box.g("config", "filter.custom.required", "true");
      writeFileSync(join(box.repo, ".git", "info", "attributes"), "README.md filter=custom\n");
    } else if (kind === "renormalize") {
      box.g("config", "merge.renormalize", "true");
      writeFileSync(join(box.repo, ".git", "info", "attributes"), "README.md text eol=lf\n");
    } else {
      const lfs = makeScript(box.root, "lfs.sh", log, "exec cat");
      box.g("config", "filter.lfs.clean", `'${lfs}' clean`);
      box.g("config", "filter.lfs.smudge", `'${lfs}' smudge`);
      box.g("config", "filter.lfs.process", `'${lfs}' process`);
      box.g("config", "filter.lfs.required", "true");
      writeFileSync(
        join(box.repo, ".git", "info", "attributes"),
        "README.md filter=lfs diff=lfs merge=lfs -text\n",
      );
    }
    const rc = makeRc(box.repo, box.env);
    assert.throws(
      () =>
        authors(
          rc,
          { base: box.base, head: oldHead, implementer: "alpha" },
          { base: newBase, head: mergeSha },
          false,
          REF,
        ),
      (err) => err instanceof Defer && err.message === "cap automatic merge",
    );
    assert.equal(countLog(log), 0, `${kind} effect executed before deferring`);
  });
}

void test("cap-eligibility automaticMerge stays native on clean merge even with unused driver", (t) => {
  const box = makeBox(t);
  const { oldHead, newBase, mergeSha } = buildMergeHistory(box, false);
  const log = join(box.root, "unused.log");
  const drv = makeScript(box.root, "unused.sh", log, 'exec git merge-file --union "$1" "$2" "$3"');
  box.g("config", "merge.unused.driver", `'${drv}' %A %O %B`);
  const rc = makeRc(box.repo, box.env);
  const res = authors(
    rc,
    { base: box.base, head: oldHead, implementer: "alpha" },
    { base: newBase, head: mergeSha },
    false,
    REF,
  );
  assert.equal(res.primary, "alpha");
  assert.equal(countLog(log), 0);
});

/** Build a rebased history where probeReplay is inconclusive (mode change) so VersionObservation runs. */
function buildRebaseHistory(box: ReturnType<typeof makeBox>, overlapping: boolean) {
  box.g("checkout", "-q", "-b", "feat", box.base);
  writeFileSync(join(box.repo, "README.md"), "feature\nline2\nline3\n");
  chmodSync(join(box.repo, "README.md"), 0o755);
  box.g("add", "README.md");
  box.g("commit", "-qm", "feat");
  const oldHead = box.g("rev-parse", "HEAD");
  box.g("checkout", "-q", "--detach", box.base);
  const newBase = overlapping
    ? box.commit({ "README.md": "line1\nline2\nupstream\n" }, "upstream")
    : box.commit({ "upstream.txt": "upstream\n" }, "upstream");
  writeFileSync(
    join(box.repo, "README.md"),
    overlapping ? "feature\nline2\nupstream\n" : "feature\nline2\nline3\n",
  );
  chmodSync(join(box.repo, "README.md"), 0o755);
  box.g("add", "README.md");
  box.g("commit", "-qm", "rebased");
  const newHead = box.g("rev-parse", "HEAD");
  return { oldHead, newBase, newHead };
}

for (const kind of ["driver", "filter", "renormalize", "env-override"] as const) {
  void test(`cap-cycle afterRebase defers before merge-tree with 0 effects on ${kind}`, (t) => {
    const box = makeBox(t);
    const { oldHead, newBase, newHead } = buildRebaseHistory(box, true);
    const log = join(box.root, `${kind}.log`);
    const callEnv = { ...box.env };
    if (kind === "driver") {
      const drv = makeScript(
        box.root,
        "driver.sh",
        log,
        'exec git merge-file --union "$1" "$2" "$3"',
      );
      box.g("config", "merge.custom.driver", `'${drv}' %A %O %B`);
      box.g("config", "merge.default", "custom");
    } else if (kind === "filter") {
      const clean = makeScript(box.root, "clean.sh", log, "exec cat");
      const smudge = makeScript(box.root, "smudge.sh", log, "exec cat");
      box.g("config", "filter.custom.clean", `'${clean}'`);
      box.g("config", "filter.custom.smudge", `'${smudge}'`);
      box.g("config", "filter.custom.required", "true");
      writeFileSync(join(box.repo, ".git", "info", "attributes"), "README.md filter=custom\n");
    } else if (kind === "renormalize") {
      box.g("config", "merge.renormalize", "true");
      writeFileSync(join(box.repo, ".git", "info", "attributes"), "README.md text eol=lf\n");
    } else {
      // Explicit caller env override (not in process.env): GIT_ATTR_SOURCE must be inspected.
      assert.equal(process.env.GIT_ATTR_SOURCE, undefined);
      callEnv.GIT_ATTR_SOURCE = "HEAD";
    }
    let mergeTreeCalls = 0;
    const rc = makeRc(box.repo, callEnv, (g) => (args, input) => {
      if (args.includes("merge-tree")) mergeTreeCalls++;
      return g(args, input);
    });
    const seen = {
      final: { base: box.base, head: oldHead, run_id: "final", implementer: "alpha" },
      rounds: [],
      snapshots: [],
    } as unknown as Parameters<typeof afterRebase>[3];
    assert.throws(
      () => afterRebase(rc, rc.git, REF, seen, newBase, newHead, () => "run land-check"),
      (err) => err instanceof Defer,
    );
    assert.equal(mergeTreeCalls, 0, `merge-tree ran ${mergeTreeCalls} times before deferring`);
    assert.equal(countLog(log), 0, `${kind} effect executed before deferring`);
  });
}

void test("cap-cycle afterRebase handles clean changed patch natively even with unused driver", (t) => {
  const box = makeBox(t);
  const { oldHead, newBase } = buildRebaseHistory(box, false);
  const newHead = box.commit({ "later.ts": "export const x = 1;\n" }, "later");
  const log = join(box.root, "unused.log");
  const drv = makeScript(box.root, "unused.sh", log, 'exec git merge-file --union "$1" "$2" "$3"');
  box.g("config", "merge.unused.driver", `'${drv}' %A %O %B`);
  const rc = makeRc(box.repo, box.env);
  const seen = {
    final: { base: box.base, head: oldHead, run_id: "final", implementer: "alpha" },
    rounds: [],
    snapshots: [],
  } as unknown as Parameters<typeof afterRebase>[3];
  const res = afterRebase(rc, rc.git, REF, seen, newBase, newHead, () => "run close");
  assert.ok(res !== null);
  assert.equal(res.reason, "post-cap-patch-changed");
  assert.ok(res.action.includes("later.ts"), res.action);
  assert.equal(countLog(log), 0);
});
