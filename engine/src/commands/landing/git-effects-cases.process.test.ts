import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  detectDiffEffects,
  detectMergeCommitEffects,
  detectReplayEffects,
  effectsGit,
} from "./git-effects.ts";

const quote = (s: string) => "'" + s.replaceAll("'", "'\"'\"'") + "'";

function makeRepo(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ao-git-effects-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  const log = join(dir, "calls.log");
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { env, encoding: "utf8", timeout: 10000 }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  const script = (name: string, body: string) => {
    const p = join(dir, name);
    writeFileSync(
      p,
      `#!/bin/sh\nset -eu\nprintf '%s\\n' ${quote(name)} >> ${quote(log)}\n${body}\n`,
      { mode: 0o755 },
    );
    return p;
  };
  const commitFiles = (files: Record<string, string>, message = "c") => {
    for (const [rel, body] of Object.entries(files)) {
      const full = join(repo, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, body);
    }
    git("add", "--", ...Object.keys(files));
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  const calls = () =>
    existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
  const check = () => effectsGit({ cwd: repo, env });
  return { dir, repo, env, git, script, commitFiles, calls, check };
}

function overlappingHistory(fx: ReturnType<typeof makeRepo>, attrLine = "") {
  const baseFiles: Record<string, string> = { "f.txt": "base\n" };
  if (attrLine !== "") baseFiles[".gitattributes"] = attrLine + "\n";
  const base = fx.commitFiles(baseFiles, "base");
  const theirs = fx.commitFiles({ "f.txt": "theirs\n" }, "theirs");
  fx.git("checkout", "-q", "--detach", base);
  const ours = fx.commitFiles({ "f.txt": "ours\n" }, "ours");
  return { base, ours, theirs };
}

void test("merge attribute matrix matches Git ll-merge driver dispatch", (t) => {
  const matrix: readonly [string, string, string, string | undefined, boolean][] = [
    ["set ignores merge.text.driver", "f.txt merge", "merge.text.driver", undefined, true],
    ["unset ignores merge.binary.driver", "f.txt -merge", "merge.binary.driver", undefined, true],
    ["text invokes merge.text.driver", "f.txt merge=text", "merge.text.driver", undefined, false],
    [
      "binary invokes merge.binary.driver",
      "f.txt merge=binary",
      "merge.binary.driver",
      undefined,
      false,
    ],
    [
      "union without driver stays isolated (#3632 control)",
      "f.txt merge=union",
      "merge.other.driver",
      undefined,
      true,
    ],
    [
      "union invokes merge.union.driver",
      "f.txt merge=union",
      "merge.union.driver",
      undefined,
      false,
    ],
    [
      "unspecified + merge.default=custom invokes driver",
      "",
      "merge.custom.driver",
      "custom",
      false,
    ],
    [
      "unspecified + dotted subsection driver invokes driver",
      "",
      "merge.my.custom.driver",
      "my.custom",
      false,
    ],
    [
      "unrelated driver pattern stays isolated",
      "*.lock merge=custom",
      "merge.custom.driver",
      undefined,
      true,
    ],
  ];
  for (const [label, attr, cfgKey, defVal, expectedIsolated] of matrix) {
    const fx = makeRepo(t);
    const { base, ours, theirs } = overlappingHistory(fx, attr);
    const drv = fx.script("drv", 'exec git merge-file --union "$1" "$2" "$3"');
    fx.git("config", cfgKey, quote(drv) + " %A %O %B");
    if (defVal !== undefined) fx.git("config", "merge.default", defVal);
    const report = detectReplayEffects(fx.check(), { mergeBase: base, ours, theirs });
    assert.deepEqual(fx.calls(), [], `${label}: driver must not execute`);
    assert.equal(report.isolated, expectedIsolated, `${label}: ${JSON.stringify(report)}`);
    if (!expectedIsolated) assert.ok(report.kinds.includes("merge-driver"), label);
  }
});

void test("disjoint edits stay isolated even with merge.default, while rename-merge detects driver", (t) => {
  // Disjoint: base -> ours adds upstream.txt, base -> theirs edits f.txt (no deletes, no overlap).
  const disjoint = makeRepo(t);
  const b1 = disjoint.commitFiles({ "f.txt": "base\n" });
  const t1 = disjoint.commitFiles({ "f.txt": "theirs\n" });
  disjoint.git("checkout", "-q", "--detach", b1);
  const o1 = disjoint.commitFiles({ "upstream.txt": "up\n" });
  const drv1 = disjoint.script("drv1", "exit 0");
  disjoint.git("config", "merge.default", "fx");
  disjoint.git("config", "merge.fx.driver", quote(drv1) + " %A %O %B");
  const r1 = detectReplayEffects(disjoint.check(), { mergeBase: b1, ours: o1, theirs: t1 });
  assert.equal(r1.isolated, true, JSON.stringify(r1));
  assert.deepEqual(disjoint.calls(), []);

  // Rename-merge: ours renames a.txt -> b.txt (where b.txt has merge=fx), theirs edits a.txt.
  const renamed = makeRepo(t);
  const b2 = renamed.commitFiles({
    "a.txt": "line1\nline2\n",
    ".gitattributes": "b.txt merge=fx\n",
  });
  const t2 = renamed.commitFiles({ "a.txt": "line1\nline2-theirs\n" });
  renamed.git("checkout", "-q", "--detach", b2);
  renamed.git("mv", "a.txt", "b.txt");
  renamed.git("commit", "-qm", "rename");
  const o2 = renamed.git("rev-parse", "HEAD");
  const drv2 = renamed.script("drv2", "exit 0");
  renamed.git("config", "merge.fx.driver", quote(drv2) + " %A %O %B");
  const r2 = detectReplayEffects(renamed.check(), { mergeBase: b2, ours: o2, theirs: t2 });
  assert.equal(r2.isolated, false, JSON.stringify(r2));
  assert.ok(r2.kinds.includes("merge-driver"));
  assert.deepEqual(renamed.calls(), []);
});

void test("diff drivers, textconv, and GIT_EXTERNAL_DIFF respect includeDiffDrivers", (t) => {
  for (const mode of ["command", "textconv", "external", "env"] as const) {
    const fx = makeRepo(t);
    const attr = mode === "command" || mode === "textconv" ? "f.txt diff=fx" : "";
    const { base, ours, theirs } = overlappingHistory(fx, attr);
    const script = fx.script(mode, "exit 0");
    if (mode === "command") fx.git("config", "diff.fx.command", quote(script));
    if (mode === "textconv") fx.git("config", "diff.fx.textconv", quote(script));
    if (mode === "external") fx.git("config", "diff.external", quote(script));
    const env = mode === "env" ? { ...fx.env, GIT_EXTERNAL_DIFF: script } : fx.env;

    const withDiff = detectReplayEffects(fx.check(), { mergeBase: base, ours, theirs, env });
    assert.equal(withDiff.isolated, false, mode);
    assert.ok(withDiff.kinds.includes("diff-driver"), mode);

    const noDiff = detectReplayEffects(fx.check(), {
      mergeBase: base,
      ours,
      theirs,
      includeDiffDrivers: false,
      env,
    });
    assert.equal(noDiff.isolated, true, `${mode}: ${JSON.stringify(noDiff)}`);

    const diffOnly = detectDiffEffects(fx.check(), { from: base, to: ours, env });
    assert.equal(diffOnly.isolated, false, `${mode} diffOnly`);
    assert.ok(diffOnly.kinds.includes("diff-driver"), `${mode} diffOnly`);
    assert.deepEqual(fx.calls(), [], `${mode}: diff driver must not run`);
  }
});

void test("filters (clean, smudge, process, required) and renormalize conversion attributes", (t) => {
  for (const key of ["clean", "smudge", "process", "required"] as const) {
    const fx = makeRepo(t);
    const { base, ours, theirs } = overlappingHistory(fx, "f.txt filter=fx");
    const script = fx.script("flt", "exec cat");
    fx.git("config", `filter.fx.${key}`, key === "required" ? "true" : quote(script));
    const report = detectReplayEffects(fx.check(), { mergeBase: base, ours, theirs });
    assert.equal(report.isolated, false, key);
    assert.ok(report.kinds.includes("filter"), `${key}: ${JSON.stringify(report)}`);
    assert.deepEqual(fx.calls(), []);
  }
  // merge.renormalize=true with text/eol conversion (no custom filter script).
  const fx = makeRepo(t);
  const { base, ours, theirs } = overlappingHistory(fx, "f.txt text eol=lf");
  fx.git("config", "merge.renormalize", "true");
  const report = detectReplayEffects(fx.check(), { mergeBase: base, ours, theirs });
  assert.equal(report.isolated, false);
  assert.equal(report.renormalize, true);
  assert.deepEqual(report.kinds, ["renormalize"]);
});

void test("attributes differing between inputs (including builtin merge=union)", (t) => {
  const fx = makeRepo(t);
  const base = fx.commitFiles({ "f.txt": "base\n" });
  const theirs = fx.commitFiles({ "f.txt": "theirs\n" });
  fx.git("checkout", "-q", "--detach", base);
  const ours = fx.commitFiles({ "f.txt": "ours\n", ".gitattributes": "f.txt merge=union\n" });
  const report = detectReplayEffects(fx.check(), { mergeBase: base, ours, theirs });
  assert.equal(report.isolated, false);
  assert.deepEqual(report.kinds, ["attributes-differ"]);
});

void test("partial clone: all objects present is isolated; missing .gitattributes blob is detected without fetch", (t) => {
  const fx = makeRepo(t);
  const base = fx.commitFiles({ "sub/.gitattributes": "f.txt merge=fx\n", "sub/f.txt": "base\n" });
  const theirs = fx.commitFiles({ "sub/f.txt": "theirs\n" });
  fx.git("checkout", "-q", "--detach", base);
  const ours = fx.commitFiles({ "sub/f.txt": "ours\n" });
  const remote = join(fx.dir, "remote.git");
  execFileSync("git", ["clone", "-q", "--bare", "--no-hardlinks", fx.repo, remote], {
    env: fx.env,
    timeout: 5000,
  });
  fx.git("config", "core.repositoryformatversion", "1");
  fx.git("config", "extensions.partialClone", "lazy");
  fx.git("config", "remote.lazy.url", "file://" + remote);
  fx.git("config", "remote.lazy.promisor", "true");
  fx.git("config", "remote.lazy.partialclonefilter", "blob:none");

  // All needed objects present locally -> isolated with promisor=true.
  const present = detectReplayEffects(fx.check(), { mergeBase: base, ours, theirs });
  assert.equal(present.isolated, true, JSON.stringify(present));
  assert.equal(present.promisor, true);

  // Remove sub/.gitattributes blob locally -> check-attr alone would silently say unspecified,
  // but our ls-tree + cat-file --batch-check catches partial-object without fetching!
  const attrBlob = fx.git("rev-parse", `${base}:sub/.gitattributes`);
  rmSync(join(fx.repo, ".git", "objects", attrBlob.slice(0, 2), attrBlob.slice(2)));
  const missing = detectReplayEffects(fx.check(), { mergeBase: base, ours, theirs });
  assert.equal(missing.isolated, false, JSON.stringify(missing));
  assert.ok(missing.kinds.includes("partial-object"));
  assert.ok(missing.findings.some((f) => f.oid === attrBlob));
  assert.equal(
    existsSync(join(fx.repo, ".git", "objects", attrBlob.slice(0, 2), attrBlob.slice(2))),
    false,
  );
});

void test("hooks, fsmonitor, special filenames, submodules, bare repo, and merge chains", (t) => {
  const fx = makeRepo(t);
  // Special filenames: leading dash and spaces.
  const base = fx.commitFiles({ "-dash.txt": "base\n", "with space.txt": "base\n" });
  const theirs = fx.commitFiles({ "-dash.txt": "theirs\n", "with space.txt": "theirs\n" });
  fx.git("checkout", "-q", "--detach", base);
  const ours = fx.commitFiles({ "-dash.txt": "ours\n", "with space.txt": "ours\n" });

  // Install hook dir and failing fsmonitor after fixture setup so only detection is measured.
  const hooksDir = join(fx.dir, "hooks");
  mkdirSync(hooksDir);
  const fsmon = fx.script("fsmonitor", "exit 1");
  fx.git("config", "core.hooksPath", hooksDir);
  fx.git("config", "core.fsmonitor", fsmon);

  const special = detectReplayEffects(fx.check(), { mergeBase: base, ours, theirs });
  assert.equal(special.isolated, true, JSON.stringify(special));
  assert.deepEqual(fx.calls(), []);

  // Merge commit chain + bare repo check.
  const tree = fx.git("rev-parse", `${ours}^{tree}`);
  const merge = fx.git("commit-tree", tree, "-p", ours, "-p", theirs, "-m", "m");
  const chainClean = detectMergeCommitEffects(fx.check(), {
    commits: [merge],
    includeDiffDrivers: false,
  });
  assert.equal(chainClean.isolated, true, JSON.stringify(chainClean));

  const bare = join(fx.dir, "bare.git");
  execFileSync("git", ["clone", "-q", "--bare", "--no-hardlinks", fx.repo, bare], {
    env: fx.env,
    timeout: 5000,
  });
  const bareGit = effectsGit({ cwd: bare, env: fx.env });
  const bareRes = detectMergeCommitEffects(bareGit, {
    commits: [merge],
    includeDiffDrivers: false,
  });
  assert.equal(bareRes.isolated, true, JSON.stringify(bareRes));
});

void test("submodule gitlinks (mode 160000) do not false-positive as missing promisor blobs", (t) => {
  const fx = makeRepo(t);
  const sub = makeRepo(t);
  const subSha1 = sub.commitFiles({ "x.txt": "1\n" });
  const subSha2 = sub.commitFiles({ "x.txt": "2\n" });
  const base = fx.commitFiles({ "a.txt": "base\n" });
  fx.git("update-index", "--add", "--cacheinfo", `160000,${subSha1},submod`);
  fx.git("commit", "-qm", "add submod");
  const baseWithSub = fx.git("rev-parse", "HEAD");
  const theirs = fx.commitFiles({ "a.txt": "theirs\n" });
  fx.git("checkout", "-q", "--detach", baseWithSub);
  fx.git("update-index", "--cacheinfo", `160000,${subSha2},submod`);
  fx.git("commit", "-qm", "bump submod");
  const ours = fx.git("rev-parse", "HEAD");

  fx.git("config", "core.repositoryformatversion", "1");
  fx.git("config", "extensions.partialClone", "lazy");
  fx.git("config", "remote.lazy.promisor", "true");
  const report = detectReplayEffects(fx.check(), { mergeBase: baseWithSub, ours, theirs });
  assert.equal(report.isolated, true, JSON.stringify(report));
  assert.equal(report.promisor, true);
  assert.ok(base.length === 40);
});
