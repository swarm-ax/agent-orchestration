import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { staleMainAdvice } from "./stale-main.ts";

const COMMIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

function cleanTestEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(base).filter(([key]) => !key.startsWith("NODE_TEST_")));
}

function makeRepo(t: { after(fn: () => void): void }) {
  const cwd = mkdtempSync(join(tmpdir(), "land-stale-reg-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" }).trim();
  const write = (rel: string, content: string) => {
    const abs = join(cwd, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-qb", "main");
  return { cwd, git, write, commit };
}

void test("F1: partial clone does not lazy-fetch missing blobs and returns one unavailable line", (t) => {
  const root = mkdtempSync(join(tmpdir(), "land-stale-partial-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seed = join(root, "seed");
  const bare = join(root, "remote.git");
  const partial = join(root, "partial");
  const marker = join(root, "upload-pack-called");
  const wrapper = join(root, "upload-pack-wrapper.sh");
  writeFileSync(wrapper, `#!/usr/bin/env bash\ntouch "${marker}"\nexec git-upload-pack "$@"\n`);
  chmodSync(wrapper, 0o755);

  const runGit = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: COMMIT_ENV, encoding: "utf8" }).trim();
  mkdirSync(seed);
  runGit(seed, "init", "-qb", "main");
  mkdirSync(join(seed, "engine/src"), { recursive: true });
  writeFileSync(join(seed, "engine/src/app.ts"), "export const app = 1;\n");
  runGit(seed, "add", "-A");
  runGit(seed, "commit", "-qm", "base");

  execFileSync("git", ["clone", "-q", "--bare", seed, bare], { env: COMMIT_ENV });
  runGit(bare, "config", "uploadpack.allowfilter", "true");
  runGit(bare, "config", "uploadpack.allowanysha1inwant", "true");

  runGit(seed, "checkout", "-qb", "feature");
  writeFileSync(join(seed, "engine/src/app.ts"), "export const app = 2;\n");
  runGit(seed, "add", "-A");
  runGit(seed, "commit", "-qm", "pr change");
  const head = runGit(seed, "rev-parse", "HEAD");
  runGit(seed, "push", "-q", bare, "feature");

  // Different stem ensures stale-main must read the missing test blob via cat-file --batch.
  runGit(seed, "checkout", "-q", "main");
  writeFileSync(
    join(seed, "engine/src/integration-check.test.ts"),
    'import { app } from "./app.ts";\nexport const check = app;\n',
  );
  runGit(seed, "add", "-A");
  runGit(seed, "commit", "-qm", "main adds test");
  const mainSha = runGit(seed, "rev-parse", "HEAD");
  runGit(seed, "push", "-q", bare, "main");

  execFileSync(
    "git",
    ["clone", "-q", "--no-checkout", "--filter=blob:none", `file://${bare}`, partial],
    { env: COMMIT_ENV },
  );
  runGit(partial, "fetch", "-q", "--filter=blob:none", "origin", "feature");
  runGit(partial, "update-ref", "refs/remotes/origin/main", mainSha);
  runGit(partial, "config", "remote.origin.uploadpack", wrapper);
  assert.equal(existsSync(marker), false);

  const line = staleMainAdvice(head, partial);
  assert.equal(existsSync(marker), false, "staleMainAdvice must never invoke upload-pack/fetch");
  assert.ok(line !== undefined, "expected unavailable advisory line");
  assert.ok(!line.includes("\n"), `expected single line, got: ${JSON.stringify(line)}`);
  assert.match(line, /^stale-main: unavailable \(/u);
});

void test("F2: deleted direct test on origin/main is never recommended", (t) => {
  const r = makeRepo(t);
  r.write("engine/src/foo.ts", "export const foo = 1;\n");
  r.write("engine/src/foo.test.ts", "export const t = 1;\n");
  r.commit("base");

  r.git("checkout", "-qb", "feature");
  r.write("engine/src/foo.ts", "export const foo = 2;\n");
  const head = r.commit("pr edits foo");

  r.git("checkout", "-q", "main");
  r.git("rm", "-q", "engine/src/foo.test.ts");
  const mainSha = r.commit("main deletes foo.test.ts");
  r.git("update-ref", "refs/remotes/origin/main", mainSha);
  r.git("checkout", "-q", "feature");

  const line = staleMainAdvice(head, r.cwd);
  assert.equal(line, undefined, `expected silence for deleted test, got: ${line}`);
});

void test("F3: rename plus concurrent edit detects max-lines crossing at destination path", (t) => {
  const r = makeRepo(t);
  const baseLines = Array.from({ length: 380 }, (_, i) => `export const v${i} = ${i};`).join("\n");
  r.write("engine/src/old.ts", `${baseLines}\n`);
  r.commit("base");

  r.git("checkout", "-qb", "feature");
  const prExtra = Array.from({ length: 12 }, (_, i) => `export const p${i} = ${i};`).join("\n");
  r.write("engine/src/old.ts", `${prExtra}\n${baseLines}\n`);
  const head = r.commit("pr grows old.ts");

  r.git("checkout", "-q", "main");
  const mainExtra = Array.from({ length: 12 }, (_, i) => `export const m${i} = ${i};`).join("\n");
  r.git("mv", "engine/src/old.ts", "engine/src/new.ts");
  r.write("engine/src/new.ts", `${baseLines}\n${mainExtra}\n`);
  const mainSha = r.commit("main renames and grows new.ts");
  r.git("update-ref", "refs/remotes/origin/main", mainSha);
  r.git("checkout", "-q", "feature");

  const line = staleMainAdvice(head, r.cwd);
  assert.ok(line !== undefined, "expected stale-main advisory for renamed max-lines crossing");
  assert.ok(!line.includes("\n"), `expected single line, got: ${JSON.stringify(line)}`);
  assert.match(line, /engine\/src\/new\.ts/u);
  assert.match(line, /max-lines 404\/400/u);
});

function withFakeGit(
  t: { after(fn: () => void): void },
  subcommand: string,
  stderrLines: readonly string[],
) {
  const fakeBin = mkdtempSync(join(tmpdir(), "land-stale-fakegit-"));
  t.after(() => rmSync(fakeBin, { recursive: true, force: true }));
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const echoes = stderrLines.map((l) => `    echo "${l}" >&2`).join("\n");
  writeFileSync(
    join(fakeBin, "git"),
    `#!/usr/bin/env bash\nfor a in "$@"; do\n  if [ "$a" = "${subcommand}" ]; then\n${echoes}\n    exit 128\n  fi\ndone\nexec "${realGit}" "$@"\n`,
  );
  chmodSync(join(fakeBin, "git"), 0o755);
  const origPath = process.env["PATH"] ?? "";
  process.env["PATH"] = `${fakeBin}:${origPath}`;
  t.after(() => {
    process.env["PATH"] = origPath;
  });
}

void test("F4a: merge-tree exit 128 emits one single unavailable line", (t) => {
  const r = makeRepo(t);
  r.write("engine/src/shared.ts", "export const s = 1;\n");
  r.commit("base");
  r.git("checkout", "-qb", "feature");
  r.write("engine/src/shared.ts", "export const s = 2;\n");
  const head = r.commit("pr edits shared");
  r.git("checkout", "-q", "main");
  r.write("engine/src/shared.ts", "export const s = 3;\n");
  r.git("update-ref", "refs/remotes/origin/main", r.commit("main edits shared"));
  r.git("checkout", "-q", "feature");

  withFakeGit(t, "merge-tree", [
    "fatal: simulated merge-tree line 1",
    "fatal: simulated merge-tree line 2",
  ]);
  const line = staleMainAdvice(head, r.cwd);
  assert.ok(line !== undefined, "merge-tree exit 128 must not be swallowed silently");
  assert.ok(!line.includes("\n"), `expected single line, got: ${JSON.stringify(line)}`);
  assert.match(line, /^stale-main: unavailable \(/u);
});

void test("F4b: multi-line git diff error emits one single unavailable line", (t) => {
  const r = makeRepo(t);
  r.write("engine/src/shared.ts", "export const s = 1;\n");
  r.commit("base");
  r.git("checkout", "-qb", "feature");
  r.write("engine/src/shared.ts", "export const s = 2;\n");
  const head = r.commit("pr edits shared");
  r.git("checkout", "-q", "main");
  r.write("engine/src/shared.ts", "export const s = 3;\n");
  r.git("update-ref", "refs/remotes/origin/main", r.commit("main edits shared"));
  r.git("checkout", "-q", "feature");

  withFakeGit(t, "diff", [
    "fatal: diff failure line 1",
    "line 2 detail",
    "line 3 detail",
    "line 4 detail",
  ]);
  const line = staleMainAdvice(head, r.cwd);
  assert.ok(line !== undefined, "expected unavailable advisory for diff error");
  assert.ok(!line.includes("\n"), `expected single line, got: ${JSON.stringify(line)}`);
  assert.match(line, /^stale-main: unavailable \(/u);
});

void test("F5: emitted merged-tree command fails when nested test fails and passes when fixed", (t) => {
  const r = makeRepo(t);
  r.write("engine/package.json", '{"type":"module"}\n');
  r.write("engine/src/commands/review/review-round-cli.ts", "export const run = () => 1;\n");
  r.commit("base");

  r.git("checkout", "-qb", "feature");
  r.write(
    "engine/src/commands/review/review-round-cli.ts",
    "export const run = () => 1; // unchanged behavior\n",
  );
  const failHead = r.commit("pr keeps run at 1");

  r.git("checkout", "-q", "main");
  r.write(
    "engine/src/commands/review/added-check.process.test.ts",
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { run } from "./review-round-cli.ts";\nvoid test("expects 2", () => { assert.equal(run(), 2); });\n',
  );
  r.git("update-ref", "refs/remotes/origin/main", r.commit("main adds failing test"));
  r.git("checkout", "-q", "feature");

  const failLine = staleMainAdvice(failHead, r.cwd);
  assert.ok(failLine !== undefined, "expected stale-main advisory");
  const failCmd = failLine.split("action: ")[1] ?? "";
  const failRes = spawnSync("bash", ["-c", failCmd], {
    cwd: r.cwd,
    env: cleanTestEnv(COMMIT_ENV),
    encoding: "utf8",
  });
  assert.notEqual(
    failRes.status,
    0,
    `expected nested failing test to exit non-zero, got 0\nstdout: ${failRes.stdout}\nstderr: ${failRes.stderr}`,
  );

  r.write("engine/src/commands/review/review-round-cli.ts", "export const run = () => 2;\n");
  const passHead = r.commit("pr satisfies test");
  const passLine = staleMainAdvice(passHead, r.cwd);
  assert.ok(passLine !== undefined, "expected stale-main advisory");
  const passCmd = passLine.split("action: ")[1] ?? "";
  const passRes = spawnSync("bash", ["-c", passCmd], {
    cwd: r.cwd,
    env: cleanTestEnv(COMMIT_ENV),
    encoding: "utf8",
  });
  assert.equal(
    passRes.status,
    0,
    `expected nested passing test to exit 0, got ${passRes.status}\nstdout: ${passRes.stdout}\nstderr: ${passRes.stderr}`,
  );
  assert.equal(r.git("worktree", "list", "--porcelain").split("\n\n").length, 1);
});

void test("F6: modify/delete conflicts are detected in both directions while F2 still holds", (t) => {
  // Direction A: origin/main deletes src/foo.ts while PR modifies src/foo.ts.
  const a = makeRepo(t);
  a.write("src/foo.ts", "export const foo = 1;\n");
  a.commit("base");
  a.git("checkout", "-qb", "feature");
  a.write("src/foo.ts", "export const foo = 2;\n");
  const headA = a.commit("pr modifies foo");
  a.git("checkout", "-q", "main");
  a.git("rm", "-q", "src/foo.ts");
  a.git("update-ref", "refs/remotes/origin/main", a.commit("main deletes foo"));
  a.git("checkout", "-q", "feature");

  const lineA = staleMainAdvice(headA, a.cwd);
  assert.ok(
    lineA !== undefined,
    "expected modify/delete conflict advisory (main deletes, PR edits)",
  );
  assert.ok(!lineA.includes("\n"), `expected single line, got: ${JSON.stringify(lineA)}`);
  assert.match(lineA, /src\/foo\.ts \(conflict\)/u);
  assert.match(lineA, /git merge-tree --write-tree/u);

  // Direction B: PR deletes src/bar.ts while origin/main modifies src/bar.ts.
  const b = makeRepo(t);
  b.write("src/bar.ts", "export const bar = 1;\n");
  b.commit("base");
  b.git("checkout", "-qb", "feature");
  b.git("rm", "-q", "src/bar.ts");
  const headB = b.commit("pr deletes bar");
  b.git("checkout", "-q", "main");
  b.write("src/bar.ts", "export const bar = 2;\n");
  b.git("update-ref", "refs/remotes/origin/main", b.commit("main modifies bar"));
  b.git("checkout", "-q", "feature");

  const lineB = staleMainAdvice(headB, b.cwd);
  assert.ok(
    lineB !== undefined,
    "expected modify/delete conflict advisory (PR deletes, main edits)",
  );
  assert.ok(!lineB.includes("\n"), `expected single line, got: ${JSON.stringify(lineB)}`);
  assert.match(lineB, /src\/bar\.ts \(conflict\)/u);
  assert.match(lineB, /git merge-tree --write-tree/u);

  // Confirm F2 still holds: origin/main deletes src/foo.test.ts while PR edits src/foo.ts.
  const c = makeRepo(t);
  c.write("src/foo.ts", "export const foo = 1;\n");
  c.write("src/foo.test.ts", "export const t = 1;\n");
  c.commit("base");
  c.git("checkout", "-qb", "feature");
  c.write("src/foo.ts", "export const foo = 2;\n");
  const headC = c.commit("pr edits foo");
  c.git("checkout", "-q", "main");
  c.git("rm", "-q", "src/foo.test.ts");
  c.git("update-ref", "refs/remotes/origin/main", c.commit("main deletes foo.test.ts"));
  c.git("checkout", "-q", "feature");

  assert.equal(staleMainAdvice(headC, c.cwd), undefined);
});

void test("F7a: consecutive spaces in test path are preserved and emitted command executes cleanly", (t) => {
  const r = makeRepo(t);
  r.write("engine/package.json", '{"type":"module"}\n');
  r.write("engine/src/app.ts", "export const run = () => 1;\n");
  r.commit("base");

  r.git("checkout", "-qb", "feature");
  r.write("engine/src/app.ts", "export const run = () => 2;\n");
  const head = r.commit("pr updates app");

  r.git("checkout", "-q", "main");
  r.write(
    "engine/src/two  spaces.test.ts",
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { run } from "./app.ts";\nvoid test("ok", () => { assert.equal(run(), 2); });\n',
  );
  r.git("update-ref", "refs/remotes/origin/main", r.commit("main adds spaced test"));
  r.git("checkout", "-q", "feature");

  const line = staleMainAdvice(head, r.cwd);
  assert.ok(line !== undefined, "expected stale-main advisory");
  assert.ok(!line.includes("\n"), `expected single line, got: ${JSON.stringify(line)}`);
  assert.ok(
    line.includes("'src/two  spaces.test.ts'"),
    `expected consecutive spaces preserved in shell quote, got: ${line}`,
  );
  const command = line.split("action: ")[1] ?? "";
  const syntax = spawnSync("bash", ["-n", "-c", command], { encoding: "utf8" });
  assert.equal(syntax.status, 0, `bash -n failed: ${syntax.stderr}`);
  const run = spawnSync("bash", ["-c", command], {
    cwd: r.cwd,
    env: cleanTestEnv(COMMIT_ENV),
    encoding: "utf8",
  });
  assert.equal(
    run.status,
    0,
    `expected spaced test command to pass, got ${run.status}\nstdout: ${run.stdout}\nstderr: ${run.stderr}`,
  );
  assert.equal(r.git("worktree", "list", "--porcelain").split("\n\n").length, 1);
});

void test("F7b: 36+ matching files stay bounded and produce syntactically valid bash command", (t) => {
  const r = makeRepo(t);
  const baseLines = Array.from({ length: 380 }, (_, i) => `export const v${i} = ${i};`).join("\n");
  const count = 36;
  for (let n = 0; n < count; n++) {
    const id = String(n).padStart(2, "0");
    r.write(`engine/src/very-long-module-directory-name/collision-file-${id}.ts`, `${baseLines}\n`);
  }
  r.commit("base");

  r.git("checkout", "-qb", "feature");
  const prExtra = Array.from({ length: 12 }, (_, i) => `export const p${i} = ${i};`).join("\n");
  for (let n = 0; n < count; n++) {
    const id = String(n).padStart(2, "0");
    r.write(
      `engine/src/very-long-module-directory-name/collision-file-${id}.ts`,
      `${prExtra}\n${baseLines}\n`,
    );
  }
  const head = r.commit("pr grows 36 files");

  r.git("checkout", "-q", "main");
  const mainExtra = Array.from({ length: 12 }, (_, i) => `export const m${i} = ${i};`).join("\n");
  for (let n = 0; n < count; n++) {
    const id = String(n).padStart(2, "0");
    r.write(
      `engine/src/very-long-module-directory-name/collision-file-${id}.ts`,
      `${baseLines}\n${mainExtra}\n`,
    );
  }
  r.git("update-ref", "refs/remotes/origin/main", r.commit("main grows 36 files"));
  r.git("checkout", "-q", "feature");

  const line = staleMainAdvice(head, r.cwd);
  assert.ok(line !== undefined, "expected stale-main advisory for 36 collisions");
  assert.ok(!line.includes("\n"), `expected single line, got: ${JSON.stringify(line)}`);
  assert.match(line, /\+31 more/u);
  const command = line.split("action: ")[1] ?? "";
  assert.ok(command.endsWith(")"), `command appears truncated: ${command.slice(-80)}`);
  const syntax = spawnSync("bash", ["-n", "-c", command], { encoding: "utf8" });
  assert.equal(syntax.status, 0, `bash -n failed (status ${syntax.status}): ${syntax.stderr}`);
});
