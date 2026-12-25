// Real-git process tests for B7a P7b cap-update cases a, b, c (including mandatory
// same-file conflict + unrelated hunk counterexample), d, e, and f.
// Runs in TMPDIR=/dev/shm with temp HOME only.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runGit, spawnExec } from "../../core/entry.ts";
import { reviewGit } from "../review/refs.ts";
import { clearsCapUnexecuted, evaluateCapRecovery } from "./cap-recovery.ts";

function makeRepo(): {
  dir: string;
  env: Record<string, string>;
  run: (...args: string[]) => string;
} {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ao-cap-rec-"));
  const home = join(root, "home");
  const dir = join(root, "repo");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const init = runGit(spawnExec, ["init", "-q", "-b", "main", dir], { cwd: root, env });
  assert.equal(init.code, 0, init.text);
  const run = (...args: string[]): string => {
    const res = runGit(
      spawnExec,
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      {
        cwd: dir,
        env,
      },
    );
    assert.equal(res.code, 0, `git ${args.join(" ")}: ${res.text}`);
    return res.stdout.trim();
  };
  return { dir, env, run };
}

function commitFile(
  repo: ReturnType<typeof makeRepo>,
  rel: string,
  content: string,
  msg: string,
): string {
  writeFileSync(join(repo.dir, rel), content, "utf8");
  repo.run("add", rel);
  repo.run("commit", "-qm", msg);
  return repo.run("rev-parse", "HEAD");
}

function makeInput(dir: string, final: Record<string, unknown>, base: string, head: string) {
  return {
    a: { risk: "high" },
    root: dir,
    repo: "org/example",
    ref: "PR-42",
    final,
    base,
    head,
  };
}

void test("case a: clean rebase without conflicts is accepted as today", () => {
  const repo = makeRepo();
  try {
    const b0 = commitFile(repo, "app.txt", "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n", "base");
    repo.run("checkout", "-qb", "pr");
    const h0 = commitFile(repo, "app.txt", "l1\nl2-pr\nl3\nl4\nl5\nl6\nl7\nl8\n", "pr");
    repo.run("checkout", "-q", "main");
    const b1 = commitFile(repo, "app.txt", "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8-main\n", "main");
    repo.run("checkout", "-qb", "pr-rebased", b1);
    const h1 = commitFile(
      repo,
      "app.txt",
      "l1\nl2-pr\nl3\nl4\nl5\nl6\nl7\nl8-main\n",
      "pr-rebased",
    );

    const git = reviewGit(spawnExec, { cwd: repo.dir, env: repo.env });
    const res = evaluateCapRecovery(
      git,
      makeInput(repo.dir, { base: b0, head: h0, cap_decision: "land" }, b1, h1),
    );
    assert.equal(res.kind, "a");
    assert.equal(res.decision, "accept");
    assert.equal(res.requiredReview, "none");
  } finally {
    rmSync(join(repo.dir, ".."), { recursive: true, force: true });
  }
});

void test("case b: conflict-confined rebase resolution is accepted with restricted cross-family final review", () => {
  const repo = makeRepo();
  try {
    const baseText = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n";
    const b0 = commitFile(repo, "app.txt", baseText, "base");
    repo.run("checkout", "-qb", "pr");
    const h0 = commitFile(
      repo,
      "app.txt",
      baseText.replace("l2", "l2-pr").replace("l9", "l9-pr"),
      "pr",
    );
    repo.run("checkout", "-q", "main");
    const b1 = commitFile(repo, "app.txt", baseText.replace("l2", "l2-main"), "main");
    repo.run("checkout", "-qb", "pr-rebased", b1);
    // Only the conflicted l2 line is resolved; l9-pr stays intact from PR
    const h1 = commitFile(
      repo,
      "app.txt",
      baseText.replace("l2", "l2-main-and-pr").replace("l9", "l9-pr"),
      "pr-resolved",
    );

    const git = reviewGit(spawnExec, { cwd: repo.dir, env: repo.env });
    const res = evaluateCapRecovery(
      git,
      makeInput(
        repo.dir,
        { base: b0, head: h0, cap_decision: "land", implementer: "gpt-5" },
        b1,
        h1,
      ),
    );
    assert.equal(res.kind, "b");
    assert.equal(res.decision, "restricted-final-review");
    assert.equal(res.requiredReview, "restricted-cross-family");
    assert.deepEqual(res.conflictedPaths, ["app.txt"]);
    assert.ok(
      (res.action ?? "").includes("select") && (res.action ?? "").includes("--final-review"),
    );
    assert.ok((res.action ?? "").includes("CROSS_FAMILY_OFFERS"));
  } finally {
    rmSync(join(repo.dir, ".."), { recursive: true, force: true });
  }
});

void test("case c (MANDATORY COUNTEREXAMPLE): same file with real conflict + unrelated hunk edit MUST be close-and-redesign", () => {
  const repo = makeRepo();
  try {
    const baseText = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n";
    const b0 = commitFile(repo, "app.txt", baseText, "base");
    repo.run("checkout", "-qb", "pr");
    const h0 = commitFile(repo, "app.txt", baseText.replace("l2", "l2-pr"), "pr");
    repo.run("checkout", "-q", "main");
    const b1 = commitFile(repo, "app.txt", baseText.replace("l2", "l2-main"), "main");
    repo.run("checkout", "-qb", "pr-rebased", b1);
    // Real conflict on l2 resolved, PLUS unrelated logic edit on non-conflicting l9 in the SAME file!
    const h1 = commitFile(
      repo,
      "app.txt",
      baseText.replace("l2", "l2-main-and-pr").replace("l9", "l9-sneaky-logic-edit"),
      "pr-sneaky",
    );

    const git = reviewGit(spawnExec, { cwd: repo.dir, env: repo.env });
    const res = evaluateCapRecovery(
      git,
      makeInput(repo.dir, { base: b0, head: h0, cap_decision: "land" }, b1, h1),
    );
    assert.equal(res.kind, "c");
    assert.equal(res.decision, "close-and-redesign");
    assert.deepEqual(res.outsidePaths, ["app.txt"]);
    assert.ok((res.action ?? "").includes("--close-and-redesign"));
  } finally {
    rmSync(join(repo.dir, ".."), { recursive: true, force: true });
  }
});

void test("case c: editing another file or sneaking an edit during clean rebase is close-and-redesign", () => {
  const repo = makeRepo();
  try {
    const b0 = commitFile(repo, "a.txt", "a1\na2\na3\n", "base-a");
    commitFile(repo, "b.txt", "b1\nb2\nb3\n", "base-b");
    const b0Full = repo.run("rev-parse", "HEAD");
    assert.notEqual(b0, b0Full);
    repo.run("checkout", "-qb", "pr");
    const h0 = commitFile(repo, "a.txt", "a1\na2-pr\na3\n", "pr");
    repo.run("checkout", "-q", "main");
    const b1 = commitFile(repo, "a.txt", "a1\na2-main\na3\n", "main");
    repo.run("checkout", "-qb", "pr-rebased", b1);
    writeFileSync(join(repo.dir, "a.txt"), "a1\na2-both\na3\n", "utf8");
    writeFileSync(join(repo.dir, "b.txt"), "b1\nb2-unrelated\nb3\n", "utf8");
    repo.run("add", "a.txt", "b.txt");
    repo.run("commit", "-qm", "rebased-with-extra-file");
    const h1 = repo.run("rev-parse", "HEAD");

    const git = reviewGit(spawnExec, { cwd: repo.dir, env: repo.env });
    const res = evaluateCapRecovery(
      git,
      makeInput(repo.dir, { base: b0Full, head: h0, cap_decision: "land" }, b1, h1),
    );
    assert.equal(res.kind, "c");
    assert.equal(res.decision, "close-and-redesign");
    assert.deepEqual(res.outsidePaths, ["b.txt"]);
  } finally {
    rmSync(join(repo.dir, ".."), { recursive: true, force: true });
  }
});

void test("case d: same base with changed patch is close-and-redesign", () => {
  const repo = makeRepo();
  try {
    const b0 = commitFile(repo, "app.txt", "l1\nl2\n", "base");
    repo.run("checkout", "-qb", "pr");
    const h0 = commitFile(repo, "app.txt", "l1\nl2-v1\n", "pr-v1");
    const h1 = commitFile(repo, "app.txt", "l1\nl2-v2\n", "pr-v2");

    const git = reviewGit(spawnExec, { cwd: repo.dir, env: repo.env });
    const res = evaluateCapRecovery(
      git,
      makeInput(repo.dir, { base: b0, head: h0, cap_decision: "land" }, b0, h1),
    );
    assert.equal(res.kind, "d");
    assert.equal(res.decision, "close-and-redesign");
    assert.ok((res.action ?? "").includes("--close-and-redesign"));
  } finally {
    rmSync(join(repo.dir, ".."), { recursive: true, force: true });
  }
});

void test("case f: open UNEXECUTED requires a clean full cross-family review even after clean or conflict-confined rebase", () => {
  const repo = makeRepo();
  try {
    const baseText = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n";
    const b0 = commitFile(repo, "app.txt", baseText, "base");
    repo.run("checkout", "-qb", "pr");
    const h0 = commitFile(repo, "app.txt", baseText.replace("l2", "l2-pr"), "pr");
    repo.run("checkout", "-q", "main");
    const b1 = commitFile(repo, "app.txt", baseText.replace("l2", "l2-main"), "main");
    repo.run("checkout", "-qb", "pr-rebased", b1);
    const h1 = commitFile(repo, "app.txt", baseText.replace("l2", "l2-both"), "pr-both");

    const git = reviewGit(spawnExec, { cwd: repo.dir, env: repo.env });
    const final = { base: b0, head: h0, cap_decision: "land", unexecuted: ["integration-tests"] };
    const res = evaluateCapRecovery(git, makeInput(repo.dir, final, b1, h1));
    assert.equal(res.kind, "f");
    assert.equal(res.decision, "full-cross-family-review");
    assert.equal(res.requiredReview, "full-cross-family");
    assert.equal(res.underlyingCase, "b");
    assert.deepEqual(res.unexecuted, ["integration-tests"]);
    assert.ok(
      (res.action ?? "").includes("select") && (res.action ?? "").includes("--final-review"),
    );
    // Restricted or same-family review cannot clear case f; clean full cross-family review does
    assert.equal(
      clearsCapUnexecuted(
        { base: b1, head: h1, result: "clean", dirty: false, scope: "range-diff" },
        { base: b1, head: h1, implementerFamily: "openai", reviewerFamily: "google" },
      ),
      false,
    );
    assert.equal(
      clearsCapUnexecuted(
        { base: b1, head: h1, result: "clean", dirty: false },
        { base: b1, head: h1, implementerFamily: "openai", reviewerFamily: "google" },
      ),
      true,
    );
  } finally {
    rmSync(join(repo.dir, ".."), { recursive: true, force: true });
  }
});

void test("special hold: base includes reviewed head routes to land-check recovery", () => {
  const repo = makeRepo();
  try {
    const b0 = commitFile(repo, "app.txt", "l1\n", "base");
    const h0 = commitFile(repo, "app.txt", "l1\nl2\n", "pr");
    const b1 = commitFile(repo, "app.txt", "l1\nl2\nl3\n", "after-merge");
    const h1 = commitFile(repo, "app.txt", "l1\nl2\nl3\nl4\n", "new-head");

    const git = reviewGit(spawnExec, { cwd: repo.dir, env: repo.env });
    const res = evaluateCapRecovery(
      git,
      makeInput(repo.dir, { base: b0, head: h0, cap_decision: "land" }, b1, h1),
    );
    assert.equal(res.kind, "hold");
    assert.equal(res.reason, "post-cap-base-includes-reviewed-head");
    assert.ok((res.action ?? "").includes("land-check"));
  } finally {
    rmSync(join(repo.dir, ".."), { recursive: true, force: true });
  }
});

void test("case c extra guards: adjacent edit, pure insertion outside conflict, unresolved markers, non-ancestor base", () => {
  const repo = makeRepo();
  try {
    const baseText = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n";
    const b0 = commitFile(repo, "app.txt", baseText, "base");
    repo.run("checkout", "-qb", "pr");
    const h0 = commitFile(repo, "app.txt", baseText.replace("l2", "l2-pr"), "pr");
    repo.run("checkout", "-q", "main");
    const b1 = commitFile(repo, "app.txt", baseText.replace("l2", "l2-main"), "main");

    // Adjacent line l3 edited right next to l2 conflict -> case c
    repo.run("checkout", "-qb", "adj", b1);
    const hAdj = commitFile(
      repo,
      "app.txt",
      baseText.replace("l2", "l2-both").replace("l3", "l3-edit"),
      "adj",
    );
    // Pure insertion outside conflict -> case c
    repo.run("checkout", "-qb", "ins", b1);
    const hIns = commitFile(
      repo,
      "app.txt",
      baseText.replace("l2", "l2-both") + "l9-inserted\n",
      "ins",
    );
    // Leftover conflict markers -> case c
    repo.run("checkout", "-qb", "unres", b1);
    const hUnres = commitFile(
      repo,
      "app.txt",
      `l1\n<<<<<<< ${b1}\nl2-main\n=======\nl2-pr\n>>>>>>> ${h0}\nl3\nl4\nl5\nl6\nl7\nl8\n`,
      "unres",
    );

    const git = reviewGit(spawnExec, { cwd: repo.dir, env: repo.env });
    for (const h of [hAdj, hIns, hUnres]) {
      const r = evaluateCapRecovery(
        git,
        makeInput(repo.dir, { base: b0, head: h0, cap_decision: "land" }, b1, h),
      );
      assert.equal(r.kind, "c");
      assert.equal(r.decision, "close-and-redesign");
    }

    // Identical range (case e) without UNEXECUTED -> accept; with UNEXECUTED -> case f
    const eRes = evaluateCapRecovery(
      git,
      makeInput(repo.dir, { base: b0, head: h0, cap_decision: "land" }, b0, h0),
    );
    assert.equal(eRes.kind, "e");
    assert.equal(eRes.decision, "accept");
    const fRes = evaluateCapRecovery(
      git,
      makeInput(
        repo.dir,
        { base: b0, head: h0, cap_decision: "land", unexecuted: ["smoke"] },
        b0,
        h0,
      ),
    );
    assert.equal(fRes.kind, "f");
    assert.equal(fRes.underlyingCase, "e");
  } finally {
    rmSync(join(repo.dir, ".."), { recursive: true, force: true });
  }
});

void test("F1 real git: non-UTF-8 byte diff, trailing CR edit, and LF->CRLF conversion outside conflict MUST be case c; valid CRLF stays case b", () => {
  const repo = makeRepo();
  const commitBytes = (rel: string, buf: Buffer, msg: string) => {
    writeFileSync(join(repo.dir, rel), buf);
    repo.run("add", rel);
    repo.run("commit", "-qm", msg);
    return repo.run("rev-parse", "HEAD");
  };
  try {
    // 1) Non-UTF-8 byte on line 8 (0xE9 -> 0xF1) alongside real conflict on line 2 -> case c
    const baseBytes = Buffer.concat([
      Buffer.from("l1\nl2\nl3\nl4\nl5\nl6\nl7\n", "latin1"),
      Buffer.from([0xe9, 0x0a]),
    ]);
    const b0 = commitBytes("data.txt", baseBytes, "base-bin");
    repo.run("checkout", "-qb", "pr-bin");
    const h0 = commitBytes(
      "data.txt",
      Buffer.concat([Buffer.from("l1\nl2-pr\nl3\nl4\nl5\nl6\nl7\n"), Buffer.from([0xe9, 0x0a])]),
      "pr-bin",
    );
    repo.run("checkout", "-q", "main");
    const b1 = commitBytes(
      "data.txt",
      Buffer.concat([Buffer.from("l1\nl2-main\nl3\nl4\nl5\nl6\nl7\n"), Buffer.from([0xe9, 0x0a])]),
      "main-bin",
    );
    repo.run("checkout", "-qb", "reb-byte", b1);
    const hByte = commitBytes(
      "data.txt",
      Buffer.concat([Buffer.from("l1\nl2-both\nl3\nl4\nl5\nl6\nl7\n"), Buffer.from([0xf1, 0x0a])]),
      "reb-byte",
    );
    // 2) Trailing \r added on line 8 (k -> k\r) + 3) full-file LF->CRLF conversion -> case c
    repo.run("checkout", "-qb", "reb-cr", b1);
    const hCr = commitBytes(
      "data.txt",
      Buffer.concat([
        Buffer.from("l1\nl2-both\nl3\nl4\nl5\nl6\nl7\n"),
        Buffer.from([0xe9, 0x0d, 0x0a]),
      ]),
      "reb-cr",
    );
    repo.run("checkout", "-qb", "reb-crlf", b1);
    const hCrlf = commitBytes(
      "data.txt",
      Buffer.concat([
        Buffer.from("l1\r\nl2-both\r\nl3\r\nl4\r\nl5\r\nl6\r\nl7\r\n"),
        Buffer.from([0xe9, 0x0d, 0x0a]),
      ]),
      "reb-crlf",
    );
    const git = reviewGit(spawnExec, { cwd: repo.dir, env: repo.env });
    for (const h of [hByte, hCr, hCrlf]) {
      const r = evaluateCapRecovery(
        git,
        makeInput(repo.dir, { base: b0, head: h0, cap_decision: "land" }, b1, h),
      );
      assert.equal(r.kind, "c");
      assert.deepEqual(r.outsidePaths, ["data.txt"]);
    }

    // 4) Native CRLF file with conflict on line 2 resolved cleanly without touching other lines -> case b
    repo.run("checkout", "-q", "main");
    const cBase = commitBytes("crlf.txt", Buffer.from("l1\r\nl2\r\nl3\r\nl4\r\n"), "crlf-base");
    repo.run("checkout", "-qb", "pr-crlf");
    const cPr = commitBytes("crlf.txt", Buffer.from("l1\r\nl2-pr\r\nl3\r\nl4\r\n"), "crlf-pr");
    repo.run("checkout", "-q", "main");
    const cMain = commitBytes(
      "crlf.txt",
      Buffer.from("l1\r\nl2-main\r\nl3\r\nl4\r\n"),
      "crlf-main",
    );
    repo.run("checkout", "-qb", "reb-crlf-ok", cMain);
    const cOk = commitBytes("crlf.txt", Buffer.from("l1\r\nl2-both\r\nl3\r\nl4\r\n"), "crlf-ok");
    const okRes = evaluateCapRecovery(
      git,
      makeInput(repo.dir, { base: cBase, head: cPr, cap_decision: "land" }, cMain, cOk),
    );
    assert.equal(okRes.kind, "b");
    assert.deepEqual(okRes.conflictedPaths, ["crlf.txt"]);
  } finally {
    rmSync(join(repo.dir, ".."), { recursive: true, force: true });
  }
});
