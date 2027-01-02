// Autonomous unit tests for dirty-tree candidate manifest computation and turn-hook attachment.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { scratchRoot } from "../../../tooling/scratch-root.ts";
import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import {
  attachManifest,
  committedEntries,
  committedManifest,
  DELETED_DIGEST,
  DELETED_MODE,
  ignoredPaths,
  manifestDigest,
  ManifestError,
  nodeTailHooks,
  rangeManifest,
  recordReview,
  reviewWriter,
  validDigest,
  workingTreeEntries,
  workingTreeManifest,
  type CheckIgnoreRunner,
  type ManifestEntry,
} from "./entry.ts";

const sha256 = (data: string | Buffer): Buffer => createHash("sha256").update(data).digest();

function git(cwd: string, ...args: string[]): string {
  const proc = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (proc.error) throw proc.error;
  if (proc.status !== 0)
    throw new Error(`git ${args.join(" ")} failed (${proc.status}): ${proc.stderr}`);
  return proc.stdout.trim();
}

function mkfifo(path: string): void {
  const proc = spawnSync("mkfifo", [path], { encoding: "utf8" });
  if (proc.error) throw proc.error;
  if (proc.status !== 0) throw new Error(`mkfifo ${path} failed: ${proc.stderr}`);
}

function withRepo(work: (repo: string, base: string) => void): void {
  const repo = mkdtempSync(join(scratchRoot(), "ao-manifest-"));
  try {
    git(repo, "init", "-q");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.invalid");
    writeFileSync(join(repo, "keep.txt"), "base-keep\n");
    writeFileSync(join(repo, "remove.txt"), "base-remove\n");
    writeFileSync(join(repo, "exec.sh"), "#!/bin/sh\necho hi\n");
    symlinkSync("target-a", join(repo, "link"));
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "base");
    const base = git(repo, "rev-parse", "HEAD");
    work(repo, base);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function hasEntry(
  entries: readonly ManifestEntry[],
  path: string,
  mode: string,
  digest: Buffer,
): boolean {
  const target = Buffer.from(path);
  return entries.some(
    (item) => item.path.equals(target) && item.mode === mode && item.digest.equals(digest),
  );
}

void test("working tree and committed manifests match across file types and deletions", () => {
  withRepo((repo, base) => {
    writeFileSync(join(repo, "keep.txt"), Buffer.from("\0modified\n"));
    unlinkSync(join(repo, "remove.txt"));
    chmodSync(join(repo, "exec.sh"), 0o755);
    unlinkSync(join(repo, "link"));
    symlinkSync("target-b", join(repo, "link"));
    writeFileSync(join(repo, "added.txt"), "new untracked\n");
    mkdirSync(join(repo, "sub"));
    writeFileSync(join(repo, "sub", "nested.txt"), "nested\n");

    const wtEntries = workingTreeEntries(repo, base);
    const wtDigest = workingTreeManifest(repo, base);
    assert.equal(validDigest(wtDigest), true);
    assert.equal(wtDigest, rangeManifest(repo, base, base, { dirty: true }));
    assert.equal(hasEntry(wtEntries, "remove.txt", DELETED_MODE, DELETED_DIGEST), true);
    assert.equal(hasEntry(wtEntries, "exec.sh", "100755", sha256("#!/bin/sh\necho hi\n")), true);
    assert.equal(hasEntry(wtEntries, "link", "120000", sha256("target-b")), true);

    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "commit exact working tree");
    const head = git(repo, "rev-parse", "HEAD");

    const cEntries = committedEntries(repo, base, head);
    const cDigest = committedManifest(repo, base, head);
    assert.deepEqual(cEntries, wtEntries);
    assert.equal(cDigest, wtDigest);
    assert.equal(cDigest, rangeManifest(repo, base, head, { dirty: false }));
  });
});

void test("deletion is distinct from empty file", () => {
  withRepo((repo, base) => {
    unlinkSync(join(repo, "remove.txt"));
    const deletedDigest = workingTreeManifest(repo, base);
    writeFileSync(join(repo, "remove.txt"), Buffer.alloc(0));
    const emptyDigest = workingTreeManifest(repo, base);
    assert.notEqual(deletedDigest, emptyDigest);
  });
});

void test("reverted edit back to base matches committed tree", () => {
  withRepo((repo, base) => {
    writeFileSync(join(repo, "keep.txt"), "changed\n");
    git(repo, "commit", "-q", "-am", "h0");
    writeFileSync(join(repo, "keep.txt"), "base-keep\n");
    writeFileSync(join(repo, "extra.txt"), "only-change\n");
    const wtDigest = workingTreeManifest(repo, base);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "revert keep and add extra");
    const head = git(repo, "rev-parse", "HEAD");
    assert.equal(wtDigest, committedManifest(repo, base, head));
  });
});

void test("fails closed on submodule gitlink", () => {
  withRepo((repo, base) => {
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${base},submod`);
    assert.throws(() => workingTreeManifest(repo, base), ManifestError);
    git(repo, "commit", "-q", "-m", "add gitlink");
    const head = git(repo, "rev-parse", "HEAD");
    assert.throws(() => committedManifest(repo, base, head), ManifestError);
  });
});

void test("fails closed on special file fifo", () => {
  withRepo((repo, base) => {
    const target = join(repo, "keep.txt");
    unlinkSync(target);
    mkfifo(target);
    assert.throws(() => workingTreeManifest(repo, base), ManifestError);
  });
});

void test("fails closed on unreadable file", () => {
  withRepo((repo, base) => {
    const secret = join(repo, "unreadable.txt");
    writeFileSync(secret, "hidden\n");
    chmodSync(secret, 0);
    try {
      if (process.geteuid?.() !== 0) {
        assert.throws(() => workingTreeManifest(repo, base), ManifestError);
      }
    } finally {
      chmodSync(secret, 0o600);
    }
  });
});

void test("filemode false still detects chmod in both directions", () => {
  withRepo((repo, base) => {
    git(repo, "config", "core.filemode", "false");
    chmodSync(join(repo, "keep.txt"), 0o755);
    writeFileSync(join(repo, "extra.txt"), "edited\n");
    const wtPlus = workingTreeEntries(repo, base);
    assert.equal(hasEntry(wtPlus, "keep.txt", "100755", sha256("base-keep\n")), true);
    const wtPlusDigest = workingTreeManifest(repo, base);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "commit under filemode false without chmod +x");
    const headPlus = git(repo, "rev-parse", "HEAD");
    assert.notEqual(wtPlusDigest, committedManifest(repo, base, headPlus));
    git(repo, "update-index", "--chmod=+x", "keep.txt");
    git(repo, "commit", "-q", "--amend", "--no-edit");
    assert.equal(wtPlusDigest, committedManifest(repo, base, git(repo, "rev-parse", "HEAD")));

    git(repo, "reset", "-q", "--hard", base);
    git(repo, "update-index", "--chmod=+x", "exec.sh");
    git(repo, "commit", "-q", "-m", "make exec executable in base");
    const execBase = git(repo, "rev-parse", "HEAD");
    git(repo, "config", "core.filemode", "false");
    chmodSync(join(repo, "exec.sh"), 0o644);
    writeFileSync(join(repo, "extra2.txt"), "edited\n");
    const wtMinus = workingTreeEntries(repo, execBase);
    assert.equal(hasEntry(wtMinus, "exec.sh", "100644", sha256("#!/bin/sh\necho hi\n")), true);
    const wtMinusDigest = workingTreeManifest(repo, execBase);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "commit under filemode false without chmod -x");
    const headMinus = git(repo, "rev-parse", "HEAD");
    assert.notEqual(wtMinusDigest, committedManifest(repo, execBase, headMinus));
    git(repo, "update-index", "--chmod=-x", "exec.sh");
    git(repo, "commit", "-q", "--amend", "--no-edit");
    assert.equal(wtMinusDigest, committedManifest(repo, execBase, git(repo, "rev-parse", "HEAD")));
  });
});

void test("fails closed on unmerged index", () => {
  withRepo((repo, base) => {
    git(repo, "checkout", "-q", "-b", "side");
    writeFileSync(join(repo, "keep.txt"), "side\n");
    git(repo, "commit", "-q", "-am", "side");
    git(repo, "checkout", "-q", base);
    writeFileSync(join(repo, "keep.txt"), "main\n");
    git(repo, "commit", "-q", "-am", "main");
    spawnSync("git", ["merge", "side"], { cwd: repo });
    assert.throws(() => workingTreeManifest(repo, base), ManifestError);
  });
});

void test("ignoredPaths handles standard and negated rules and rejects ambiguous output", () => {
  withRepo((repo) => {
    writeFileSync(join(repo, ".gitignore"), ".venv/\nnode_modules/\nsub/*\n!sub/f\n");
    for (const name of [".venv", "node_modules", "sub"]) {
      mkdirSync(join(repo, name), { recursive: true });
    }
    const found = ignoredPaths(repo, [
      Buffer.from(".venv"),
      Buffer.from("node_modules"),
      Buffer.from("sub"),
      Buffer.from("sub/f"),
    ]);
    assert.deepEqual(found, new Set([".venv", "node_modules"]));

    const fake =
      (stdout: Buffer): CheckIgnoreRunner =>
      () => ({ status: 0, stdout, stderr: Buffer.alloc(0) });
    assert.throws(
      () => ignoredPaths(repo, [Buffer.from("sub")], process.env, fake(Buffer.from("sub\0"))),
      ManifestError,
    );
    assert.throws(
      () => ignoredPaths(repo, [Buffer.from("sub")], process.env, fake(Buffer.from("./other\0"))),
      ManifestError,
    );
    assert.throws(
      () => ignoredPaths(repo, [Buffer.from("sub")], process.env, fake(Buffer.from("./sub"))),
      ManifestError,
    );
  });
});

void test("attachManifest and nodeTailHooks attach digest on dirty first round and respect guards", () => {
  withRepo((repo, base) => {
    writeFileSync(join(repo, "keep.txt"), "committed-edit\n");
    git(repo, "commit", "-q", "-am", "second");
    const head = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "keep.txt"), "dirty-edit\n");
    const expected = workingTreeManifest(repo, base);
    const tail = nodeTailHooks({
      adjudicate: false,
      validateEvidence: () => undefined,
      repoDir: repo,
      env: { ...process.env, GIT_TRACE: "1" },
    });
    assert.deepEqual(tail.manifest({ dirty: true, base, head, result: "clean" }), {
      candidate_manifest_sha256: expected,
    });
    assert.deepEqual(attachManifest(repo, { dirty: false, base, head, result: "clean" }), {});
    assert.deepEqual(attachManifest(repo, { dirty: true, base, head, delta_from: base }), {});
    assert.deepEqual(attachManifest(repo, { dirty: true, base, head: base }), {});
    assert.deepEqual(
      attachManifest(repo, { dirty: true, base, head, candidate_sha256: "b".repeat(64) }),
      {},
    );
    assert.deepEqual(attachManifest(repo, { dirty: true, base, head, resolves: ["r0"] }), {});
    assert.deepEqual(attachManifest(repo, { dirty: true, base, head, scope: "range-diff" }), {});

    git(repo, "update-index", "--assume-unchanged", "keep.txt");
    try {
      assert.deepEqual(attachManifest(repo, { dirty: true, base, head }), {});
    } finally {
      git(repo, "update-index", "--no-assume-unchanged", "keep.txt");
    }

    git(repo, "checkout", "--", "keep.txt");
    assert.deepEqual(attachManifest(repo, { dirty: true, base, head, result: "clean" }), {});
  });
});

void test("manifestDigest matches pinned orch-review-manifest-v1 golden vector", () => {
  const digest = manifestDigest("a".repeat(40), [
    { path: Buffer.from("gone.txt"), mode: DELETED_MODE, digest: DELETED_DIGEST },
    { path: Buffer.from("a.txt"), mode: "100644", digest: sha256("hello\n") },
  ]);
  assert.equal(digest, "21affd09495498295ca5f923586ef0e507f27c648b8fc5e1d43775d1d7c04068");
});

void test("non-UTF-8 symlink target hashes raw bytes without U+FFFD collision", () => {
  withRepo((repo, base) => {
    const rawTarget = Buffer.from([0x74, 0x61, 0x72, 0x67, 0x65, 0x74, 0x2d, 0xff]);
    const replacementTarget = Buffer.from("target-\ufffd", "utf8");
    const linkPath = join(repo, "badlink");

    symlinkSync(replacementTarget, linkPath);
    const replacementDigest = workingTreeManifest(repo, base);
    unlinkSync(linkPath);

    symlinkSync(rawTarget, linkPath);
    const rawEntries = workingTreeEntries(repo, base);
    const rawDigest = workingTreeManifest(repo, base);
    assert.equal(hasEntry(rawEntries, "badlink", "120000", sha256(rawTarget)), true);
    assert.notEqual(rawDigest, replacementDigest);

    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "commit raw symlink");
    const head = git(repo, "rev-parse", "HEAD");
    assert.equal(rawDigest, committedManifest(repo, base, head));
  });
});

void test("scanUntrackedHazards rejects untracked nested fifo and nested .git but prunes ignored dir", () => {
  withRepo((repo, base) => {
    mkdirSync(join(repo, "sub"));
    mkfifo(join(repo, "sub", "hidden.fifo"));
    assert.throws(() => workingTreeManifest(repo, base), ManifestError);
    unlinkSync(join(repo, "sub", "hidden.fifo"));

    mkdirSync(join(repo, "sub", ".git"));
    assert.throws(() => workingTreeManifest(repo, base), ManifestError);
    rmSync(join(repo, "sub"), { recursive: true, force: true });

    writeFileSync(join(repo, ".gitignore"), "ignored_dir/\n");
    mkdirSync(join(repo, "ignored_dir"));
    mkfifo(join(repo, "ignored_dir", "nested.fifo"));
    assert.equal(validDigest(workingTreeManifest(repo, base)), true);
  });
});

void test("attachManifest catches ManifestError and OS errors but lets TypeError escape recordReview before lock or write", () => {
  withRepo((repo, base) => {
    writeFileSync(join(repo, "keep.txt"), "committed-edit\n");
    git(repo, "commit", "-q", "-am", "second");
    const head = git(repo, "rev-parse", "HEAD");
    const row = { dirty: true, base, head, result: "clean" };

    assert.deepEqual(
      attachManifest(repo, row, process.env, () => {
        throw new ManifestError("simulated manifest error");
      }),
      {},
    );
    assert.deepEqual(
      attachManifest(repo, row, process.env, () => {
        const err = new Error("simulated ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }),
      {},
    );

    const stateDir = mkdtempSync(join(scratchRoot(), "ao-manifest-escape-"));
    try {
      const ledgerPath = join(stateDir, "ledger.jsonl");
      writeFileSync(ledgerPath, "");
      let lockCalled = false;
      let beforeWriteCalled = false;
      resetWrite();
      assert.throws(
        () =>
          recordReview(
            {
              path: ledgerPath,
              record: { event: "review-round", run_id: "r1", repo: "x", ref: "PR-7", ...row },
              now: "2026-12-26T10:00:00",
              selfLimit: 2,
              aliases: new Map(),
              options: { max_rounds: 3, on_cap: "final-review", post_cap_fix_review: "never" },
              adjudicate: false,
              coordinates: { base, head },
              repoDir: repo,
              beforeWrite: () => {
                beforeWriteCalled = true;
              },
            },
            {
              env: { AO_HOST_ID: "fixture" },
              locks: {
                lock: (_lockPath, work) => {
                  lockCalled = true;
                  return work();
                },
              },
              realpath: (p) => realpathSync(p),
              makedirs: (dir) => {
                mkdirSync(dir, { recursive: true });
              },
              refresh: () => undefined,
              write: reviewWriter(
                ledgerPath,
                { map: new Map(), text: "" },
                {
                  env: { AO_HOST_ID: "fixture" },
                  skillVersion: "1.0.0",
                  durable: false,
                },
              ),
              checkoutIdentity: () => ["x"],
              refRows: () => [],
              entries: () => [],
              shadowMatch: (_row, admitted) => admitted,
              redesignRounds: () => [],
              decorate: (entry) => entry,
              admit: () => undefined,
              turn: {
                retry: () => "",
                checkoutHead: () => head,
                historyContext: () => ({}),
                implementerRuns: () => new Set(),
                fullCoverage: () => false,
                shadowMatch: (_row, admitted) => admitted,
                mergeRequest: () => [base, head],
                bindCandidate: () => ({}),
                sameTarget: () => true,
              },
              cap: {
                retry: () => "",
                patch: {
                  retry: () => "",
                  patchId: () => ({ diff: "nonempty" }),
                  observe: () => ({ source: "checkout", supplied: base }),
                  compare: () => ({ kind: "patch-changed" }),
                },
                roundPolicy: () => ({}),
                capCommand: () => "",
                capAction: () => "",
                replayCycle: () => "",
                validateCycle: () => undefined,
                acceptVerdict: () => ({}),
                checkCapRebase: () => ({}),
                selectedReview: () => true,
                updatedRangeAction: () => "",
                capRuns: () => new Set(),
                hygieneDelta: () => false,
                history: () => ({ rounds: [], decision: {}, final: {}, snapshots: [] }),
                correctionPolicy: (options) => options,
                unresolvedSlot: () => false,
                prCoordinates: () => undefined,
              },
              tail: {
                adjudications: () => [],
                evidence: () => undefined,
                manifest: (effective) =>
                  attachManifest(repo, effective, process.env, () => {
                    throw new TypeError("unexpected manifest failure");
                  }),
                ci: () => ({ failed: [], fixes: [] }),
              },
            },
          ),
        { name: "TypeError", message: "unexpected manifest failure" },
      );
      assert.equal(lockCalled, false, "reviews lock must not be acquired before attachManifest");
      assert.equal(beforeWriteCalled, false, "beforeWrite/stdout commit must not run on escape");
      assert.equal(writeGuard(["review-round"]), undefined, "writeGuard must remain clean");
      assert.equal(readFileSync(ledgerPath, "utf8"), "", "ledger.jsonl must remain 0 bytes");
      assert.deepEqual(
        readdirSync(stateDir),
        ["ledger.jsonl"],
        "no lock file or receipt may remain in stateDir",
      );
    } finally {
      resetWrite();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
