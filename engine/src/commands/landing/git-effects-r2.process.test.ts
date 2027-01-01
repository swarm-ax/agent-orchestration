import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { detectReplayEffects, effectsGit } from "./git-effects.ts";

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
      timeout: 5000,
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
