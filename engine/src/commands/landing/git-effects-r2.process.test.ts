import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import {
  detectDiffEffects,
  detectMergeCommitEffects,
  detectReplayEffects,
  effectsGit,
} from "./git-effects.ts";

const quote = (s: string) => "'" + s.replaceAll("'", "'\"'\"'") + "'";

function makeRepo(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ao-git-effects-r2-"));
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
    GIT_TERMINAL_PROMPT: "0",
  };
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], {
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    }).trim();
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
  const commitFiles = (files: Record<string, string>, msg = "c") => {
    for (const [rel, body] of Object.entries(files)) {
      const full = join(repo, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, body);
    }
    git("add", "--", ...Object.keys(files));
    git("commit", "-qm", msg);
    return git("rev-parse", "HEAD");
  };
  const calls = () =>
    existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
  return { dir, home, repo, env, git, script, commitFiles, calls };
}

function overlap(fx: ReturnType<typeof makeRepo>, file = "f.txt") {
  const base = fx.commitFiles({ [file]: "base\n" }, "base");
  const theirs = fx.commitFiles({ [file]: "theirs\n" }, "theirs");
  fx.git("checkout", "-q", "--detach", base);
  const ours = fx.commitFiles({ [file]: "ours\n" }, "ours");
  return { base, ours, theirs };
}

void test("R2-1: empty partialclonefilter and multi-valued promisor=true then false detect missing blob", (t) => {
  for (const mode of ["empty-filter", "true-then-false"] as const) {
    const fx = makeRepo(t);
    const base = fx.commitFiles({ "README.md": "base\n" });
    const theirs = fx.commitFiles({ "README.md": "theirs\n" });
    fx.git("checkout", "-q", "--detach", base);
    const ours = fx.commitFiles({ "up.txt": "up\n" });
    const remote = join(fx.dir, "remote.git");
    execFileSync("git", ["clone", "-q", "--bare", "--no-hardlinks", fx.repo, remote], {
      env: fx.env,
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    const blob = fx.git("rev-parse", `${base}:README.md`);
    rmSync(join(fx.repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    fx.git("config", "remote.lazy.url", "file://" + remote + ".offline");
    if (mode === "empty-filter") {
      fx.git("config", "remote.lazy.partialclonefilter", "");
    } else {
      fx.git("config", "--add", "remote.lazy.promisor", "true");
      fx.git("config", "--add", "remote.lazy.promisor", "false");
    }
    const r = detectReplayEffects(effectsGit({ cwd: fx.repo, env: fx.env }), {
      mergeBase: base,
      ours,
      theirs,
      includeDiffDrivers: false,
    });
    assert.equal(r.promisor, true, `${mode}: ${JSON.stringify(r)}`);
    assert.equal(r.isolated, false, `${mode}: ${JSON.stringify(r)}`);
    assert.ok(r.kinds.includes("partial-object"), `${mode}: ${JSON.stringify(r)}`);
    assert.ok(
      r.findings.some((f) => f.oid === blob),
      `${mode}: ${JSON.stringify(r)}`,
    );
  }
});

void test("R2-2: any env difference including HOME refuses, and global/include/worktree config is modeled", (t) => {
  const fx = makeRepo(t);
  const { base, ours, theirs } = overlap(fx);
  const otherHome = join(fx.dir, "other-home");
  mkdirSync(otherHome, { recursive: true });
  const drv = fx.script("drv", 'exec git merge-file --union "$1" "$2" "$3"');
  writeFileSync(
    join(otherHome, ".gitconfig"),
    `[merge]\n\tdefault = fx\n[merge "fx"]\n\tdriver = ${quote(drv)} %A %O %B\n`,
  );

  // Different HOME in opts.env vs effectsGit bound env MUST refuse (not compare a key allowlist).
  const rDiffHome = detectReplayEffects(effectsGit({ cwd: fx.repo, env: fx.env }), {
    mergeBase: base,
    ours,
    theirs,
    includeDiffDrivers: false,
    env: { ...fx.env, HOME: otherHome },
  });
  assert.equal(rDiffHome.isolated, false, JSON.stringify(rDiffHome));
  assert.deepEqual(rDiffHome.kinds, ["unreadable"]);

  // Same env with HOME=otherHome sees global config and detects merge-driver.
  const rGlobal = detectReplayEffects(
    effectsGit({ cwd: fx.repo, env: { ...fx.env, HOME: otherHome } }),
    { mergeBase: base, ours, theirs, includeDiffDrivers: false },
  );
  assert.equal(rGlobal.isolated, false, JSON.stringify(rGlobal));
  assert.ok(rGlobal.kinds.includes("merge-driver"));

  // include.path config is modeled.
  const inc = join(fx.dir, "inc.cfg");
  writeFileSync(inc, `[merge]\n\tdefault = fx\n[merge "fx"]\n\tdriver = ${quote(drv)} %A %O %B\n`);
  fx.git("config", "include.path", inc);
  const rInc = detectReplayEffects(effectsGit({ cwd: fx.repo, env: fx.env }), {
    mergeBase: base,
    ours,
    theirs,
    includeDiffDrivers: false,
  });
  assert.equal(rInc.isolated, false, JSON.stringify(rInc));
  assert.ok(rInc.kinds.includes("merge-driver"));
  fx.git("config", "--unset", "include.path");

  // Multi-valued merge.default (first fx, second empty) still treats fx as active.
  fx.git("config", "merge.fx.driver", quote(drv) + " %A %O %B");
  fx.git("config", "--add", "merge.default", "fx");
  fx.git("config", "--add", "merge.default", "");
  const rMulti = detectReplayEffects(effectsGit({ cwd: fx.repo, env: fx.env }), {
    mergeBase: base,
    ours,
    theirs,
    includeDiffDrivers: false,
  });
  assert.equal(rMulti.isolated, false, JSON.stringify(rMulti));
  assert.ok(rMulti.kinds.includes("merge-driver"));

  // Worktree config (extensions.worktreeConfig=true) is modeled.
  const wtFx = makeRepo(t);
  const wh = overlap(wtFx);
  const wdrv = wtFx.script("wdrv", 'exec git merge-file --union "$1" "$2" "$3"');
  const wt = join(wtFx.dir, "wt");
  wtFx.git("worktree", "add", "-q", "--detach", wt, wh.ours);
  wtFx.git("config", "extensions.worktreeConfig", "true");
  execFileSync("git", ["-C", wt, "config", "--worktree", "merge.default", "wfx"], {
    env: wtFx.env,
  });
  execFileSync(
    "git",
    ["-C", wt, "config", "--worktree", "merge.wfx.driver", quote(wdrv) + " %A %O %B"],
    { env: wtFx.env },
  );
  const rWt = detectReplayEffects(effectsGit({ cwd: wt, env: wtFx.env }), {
    mergeBase: wh.base,
    ours: wh.ours,
    theirs: wh.theirs,
    includeDiffDrivers: false,
  });
  assert.equal(rWt.isolated, false, JSON.stringify(rWt));
  assert.ok(rWt.kinds.includes("merge-driver"));
  assert.deepEqual(fx.calls(), []);
  assert.deepEqual(wtFx.calls(), []);
});

void test("R2-3: replace refs, grafts file, and GIT_GRAFT_FILE / GIT_REPLACE_REF_BASE refuse", (t) => {
  // Replace ref changing commit / tree.
  const fx = makeRepo(t);
  const { base, ours, theirs } = overlap(fx);
  fx.git("replace", base, ours);
  const rRep = detectReplayEffects(effectsGit({ cwd: fx.repo, env: fx.env }), {
    mergeBase: base,
    ours,
    theirs,
    includeDiffDrivers: false,
  });
  assert.equal(rRep.isolated, false, JSON.stringify(rRep));
  assert.deepEqual(rRep.kinds, ["unreadable"]);

  // .git/info/grafts file present.
  const gFx = makeRepo(t);
  const gh = overlap(gFx);
  writeFileSync(join(gFx.repo, ".git", "info", "grafts"), `${gh.ours}\n`);
  const rGraft = detectReplayEffects(effectsGit({ cwd: gFx.repo, env: gFx.env }), {
    mergeBase: gh.base,
    ours: gh.ours,
    theirs: gh.theirs,
    includeDiffDrivers: false,
  });
  assert.equal(rGraft.isolated, false, JSON.stringify(rGraft));
  assert.deepEqual(rGraft.kinds, ["unreadable"]);

  // GIT_GRAFT_FILE and GIT_REPLACE_REF_BASE in env refuse.
  const clean = makeRepo(t);
  const ch = overlap(clean);
  for (const [k, v] of [
    ["GIT_GRAFT_FILE", join(clean.dir, "grafts")],
    ["GIT_REPLACE_REF_BASE", "refs/custom-replace/"],
  ] as const) {
    const r = detectReplayEffects(effectsGit({ cwd: clean.repo, env: { ...clean.env, [k]: v } }), {
      mergeBase: ch.base,
      ours: ch.ours,
      theirs: ch.theirs,
      includeDiffDrivers: false,
    });
    assert.equal(r.isolated, false, `${k}: ${JSON.stringify(r)}`);
    assert.deepEqual(r.kinds, ["unreadable"]);
  }
});

void test("R2-4: cwd in subdirectory or inside .git refuses instead of mis-resolving /f attributes", (t) => {
  const fx = makeRepo(t);
  const sub = join(fx.repo, "sub");
  const base = fx.commitFiles({ f: "base\n", "sub/keep": "1\n" });
  const theirs = fx.commitFiles({ f: "theirs\n" });
  fx.git("checkout", "-q", "--detach", base);
  const ours = fx.commitFiles({ f: "ours\n" });
  const drv = fx.script("drv", 'exec git merge-file --union "$1" "$2" "$3"');
  fx.git("config", "merge.fx.driver", quote(drv) + " %A %O %B");
  writeFileSync(join(fx.repo, ".git", "info", "attributes"), "/f merge=fx\n");

  // Subdirectory cwd must refuse (not claim isolated by checking sub/f).
  const rSub = detectReplayEffects(effectsGit({ cwd: sub, env: fx.env }), {
    mergeBase: base,
    ours,
    theirs,
    includeDiffDrivers: false,
  });
  assert.equal(rSub.isolated, false, JSON.stringify(rSub));
  assert.deepEqual(rSub.kinds, ["unreadable"]);

  // Inside .git/ of a non-bare repo must also refuse.
  const rDotGit = detectReplayEffects(effectsGit({ cwd: join(fx.repo, ".git"), env: fx.env }), {
    mergeBase: base,
    ours,
    theirs,
    includeDiffDrivers: false,
  });
  assert.equal(rDotGit.isolated, false, JSON.stringify(rDotGit));
  assert.deepEqual(rDotGit.kinds, ["unreadable"]);
  assert.deepEqual(fx.calls(), []);
});

void test("R2-5: global ~/.gitconfig trace2.*Target writes zero files during detection", (t) => {
  const fx = makeRepo(t);
  const { base, ours, theirs } = overlap(fx);
  const gEvent = join(fx.dir, "global-event.jsonl");
  const gPerf = join(fx.dir, "global-perf.log");
  const gNorm = join(fx.dir, "global-normal.log");
  writeFileSync(
    join(fx.home, ".gitconfig"),
    `[trace2]\n\teventTarget = ${gEvent}\n\tperfTarget = ${gPerf}\n\tnormalTarget = ${gNorm}\n`,
  );
  const r = detectReplayEffects(effectsGit({ cwd: fx.repo, env: fx.env }), {
    mergeBase: base,
    ours,
    theirs,
  });
  assert.equal(r.isolated, true, JSON.stringify(r));
  for (const file of [gEvent, gPerf, gNorm])
    assert.equal(existsSync(file), false, `detector must not write global trace file ${file}`);
});

void test("R3-1: criss-cross multiple merge bases refuse in both detectMergeCommitEffects and detectReplayEffects", (t) => {
  const fx = makeRepo(t);
  const root = fx.commitFiles({ "f.txt": "root\n" }, "root");
  const a1 = fx.commitFiles({ "f.txt": "a1\n", "a.txt": "a1\n" }, "a1");
  fx.git("checkout", "-q", "--detach", root);
  const b1 = fx.commitFiles({ "f.txt": "b1\n", "b.txt": "b1\n" }, "b1");
  // Criss-cross merges: a2 and b2 both have parents (a1, b1) so merge-base --all a2 b2 = {a1, b1}.
  const treeA2 = fx.git("rev-parse", `${a1}^{tree}`);
  const a2 = fx.git("commit-tree", treeA2, "-p", a1, "-p", b1, "-m", "a2");
  const treeB2 = fx.git("rev-parse", `${b1}^{tree}`);
  const b2 = fx.git("commit-tree", treeB2, "-p", b1, "-p", a1, "-m", "b2");
  const top = fx.git("commit-tree", treeA2, "-p", a2, "-p", b2, "-m", "top");
  const git = effectsGit({ cwd: fx.repo, env: fx.env });

  const rm = detectMergeCommitEffects(git, { commits: [top], includeDiffDrivers: false });
  assert.equal(rm.isolated, false, JSON.stringify(rm));
  assert.deepEqual(rm.kinds, ["unreadable"]);

  const rr = detectReplayEffects(git, {
    mergeBase: a1,
    ours: a2,
    theirs: b2,
    includeDiffDrivers: false,
  });
  assert.equal(rr.isolated, false, JSON.stringify(rr));
  assert.deepEqual(rr.kinds, ["unreadable"]);
});

void test("R3-2: empty driver/filter names (merge=, filter=, diff=, merge.default='') are detected", (t) => {
  // f.txt merge= + merge..driver
  const fm = makeRepo(t);
  const b1 = fm.commitFiles({ "f.txt": "base\n", ".gitattributes": "f.txt merge=\n" });
  const t1 = fm.commitFiles({ "f.txt": "theirs\n" });
  fm.git("checkout", "-q", "--detach", b1);
  const o1 = fm.commitFiles({ "f.txt": "ours\n" });
  const mdrv = fm.script("mdrv", 'exec git merge-file --union "$1" "$2" "$3"');
  fm.git("config", "merge..driver", quote(mdrv) + " %A %O %B");
  const rm = detectReplayEffects(effectsGit({ cwd: fm.repo, env: fm.env }), {
    mergeBase: b1,
    ours: o1,
    theirs: t1,
    includeDiffDrivers: false,
  });
  assert.equal(rm.isolated, false, JSON.stringify(rm));
  assert.ok(rm.kinds.includes("merge-driver"), JSON.stringify(rm));
  assert.deepEqual(fm.calls(), []);

  // merge.default = "" + merge..driver
  const fd = makeRepo(t);
  const hd = overlap(fd);
  const ddrv = fd.script("ddrv", 'exec git merge-file --union "$1" "$2" "$3"');
  fd.git("config", "merge.default", "");
  fd.git("config", "merge..driver", quote(ddrv) + " %A %O %B");
  const rdef = detectReplayEffects(effectsGit({ cwd: fd.repo, env: fd.env }), {
    mergeBase: hd.base,
    ours: hd.ours,
    theirs: hd.theirs,
    includeDiffDrivers: false,
  });
  assert.equal(rdef.isolated, false, JSON.stringify(rdef));
  assert.ok(rdef.kinds.includes("merge-driver"), JSON.stringify(rdef));
  assert.deepEqual(fd.calls(), []);

  // f.txt filter= + filter..clean and f.txt diff= + diff..command
  const ff = makeRepo(t);
  const b2 = ff.commitFiles({ "f.txt": "base\n", ".gitattributes": "f.txt filter= diff=\n" });
  const t2 = ff.commitFiles({ "f.txt": "theirs\n" });
  ff.git("checkout", "-q", "--detach", b2);
  const o2 = ff.commitFiles({ "f.txt": "ours\n" });
  const flt = ff.script("flt", "exec cat");
  const dcmd = ff.script("dcmd", "exit 0");
  ff.git("config", "filter..clean", quote(flt));
  ff.git("config", "diff..command", quote(dcmd));
  const rf = detectReplayEffects(effectsGit({ cwd: ff.repo, env: ff.env }), {
    mergeBase: b2,
    ours: o2,
    theirs: t2,
    includeDiffDrivers: false,
  });
  assert.equal(rf.isolated, false, JSON.stringify(rf));
  assert.ok(rf.kinds.includes("filter"), JSON.stringify(rf));
  const rdiff = detectDiffEffects(effectsGit({ cwd: ff.repo, env: ff.env }), { from: b2, to: o2 });
  assert.equal(rdiff.isolated, false, JSON.stringify(rdiff));
  assert.ok(rdiff.kinds.includes("diff-driver"), JSON.stringify(rdiff));
  assert.deepEqual(ff.calls(), []);
});

void test("R3-3: mutating env object after effectsGit is detected against frozen bound copy", (t) => {
  const fx = makeRepo(t);
  const { base, ours, theirs } = overlap(fx);
  const otherHome = join(fx.dir, "mutated-home");
  mkdirSync(otherHome, { recursive: true });
  const mutableEnv: Record<string, string | undefined> = { ...fx.env };
  const git = effectsGit({ cwd: fx.repo, env: mutableEnv });
  mutableEnv["HOME"] = otherHome;
  const r = detectReplayEffects(git, {
    mergeBase: base,
    ours,
    theirs,
    includeDiffDrivers: false,
    env: mutableEnv,
  });
  assert.equal(r.isolated, false, JSON.stringify(r));
  assert.deepEqual(r.kinds, ["unreadable"]);
});

void test("R3-4: legacy crlf attribute with merge.renormalize=true detects renormalize", (t) => {
  for (const attr of ["f.txt crlf", "f.txt crlf=input"] as const) {
    const fx = makeRepo(t);
    const base = fx.commitFiles({ "f.txt": "base\n", ".gitattributes": attr + "\n" });
    const theirs = fx.commitFiles({ "f.txt": "theirs\n" });
    fx.git("checkout", "-q", "--detach", base);
    const ours = fx.commitFiles({ "f.txt": "ours\n" });
    fx.git("config", "merge.renormalize", "true");
    const r = detectReplayEffects(effectsGit({ cwd: fx.repo, env: fx.env }), {
      mergeBase: base,
      ours,
      theirs,
      includeDiffDrivers: false,
    });
    assert.equal(r.isolated, false, `${attr}: ${JSON.stringify(r)}`);
    assert.ok(r.kinds.includes("renormalize"), `${attr}: ${JSON.stringify(r)}`);
  }
});
