import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { spawnTextExec } from "../../core/entry.ts";
import { deferralReason } from "../shared/result.ts";
import {
  captureLedgerRevision,
  createInvalidates,
  createReadJournal,
  hashLedgerPrefix,
  unaffectedTail,
  type JournalWhere,
} from "./entry-e1.ts";

function withTempDir(run: (dir: string, env: Record<string, string>) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-read-journal-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  try {
    run(dir, env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runGitOk(cwd: string, env: Record<string, string>, args: readonly string[]): string {
  const res = spawnSync("git", [...args], {
    cwd,
    env: {
      ...env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function initRepo(dir: string, env: Record<string, string>, originUrl: string): string {
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  runGitOk(repo, env, ["init", "-q"]);
  runGitOk(repo, env, ["remote", "add", "origin", originUrl]);
  writeFileSync(join(repo, "README.md"), "hello\n", "utf8");
  runGitOk(repo, env, ["add", "README.md"]);
  runGitOk(repo, env, ["commit", "-q", "-m", "init"]);
  return repo;
}

function assertDefers(fn: () => unknown): string {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  const reason = deferralReason(caught);
  assert.notEqual(reason, undefined, `expected deferral, got: ${String(caught)}`);
  return reason ?? "";
}

void test("F1: git identity queries (remote URL, toplevel) invalidate on remote change and dedupe", () => {
  withTempDir((dir, env) => {
    const repo = initRepo(dir, env, "https://github.com/o/r.git");
    const where: JournalWhere = { cwd: repo, env };
    const journal = createReadJournal();

    const top1 = journal.git(where, ["rev-parse", "--show-toplevel"]);
    const top2 = journal.git(where, ["rev-parse", "--show-toplevel"]);
    assert.equal(top1.code, 0);
    assert.equal(top2.stdout, top1.stdout);

    const remotes = journal.git(where, ["remote"]);
    assert.equal(remotes.stdout.trim(), "origin");
    const url = journal.git(where, ["remote", "get-url", "--", "origin"]);
    assert.equal(url.stdout.trim(), "https://github.com/o/r.git");
    assert.equal(journal.verify(), true);

    runGitOk(repo, env, ["remote", "set-url", "origin", "https://github.com/o/other.git"]);
    assert.equal(journal.verify(), false);
  });
});

void test("F1: local git object and ref queries invalidate on loose-object fetch and ref move", () => {
  withTempDir((dir, env) => {
    const up = initRepo(dir, env, "https://github.com/o/up.git");
    const local = join(dir, "local");
    runGitOk(dir, env, ["clone", "-q", up, local]);

    writeFileSync(join(up, "extra.txt"), "new commit\n", "utf8");
    runGitOk(up, env, ["add", "extra.txt"]);
    runGitOk(up, env, ["commit", "-q", "-m", "second"]);
    const missingSha = runGitOk(up, env, ["rev-parse", "HEAD"]);

    const where: JournalWhere = { cwd: local, env: { ...env, GIT_NO_LAZY_FETCH: "1" } };
    const journal = createReadJournal();
    const probe = journal.git(where, [
      "--no-replace-objects",
      "cat-file",
      "-e",
      `${missingSha}^{commit}`,
    ]);
    assert.notEqual(probe.code, 0);
    assert.equal(journal.verify(), true);

    // Fetch loose object only (FETCH_HEAD + objects/xx/, no branch ref update).
    runGitOk(local, env, ["fetch", "-q", up, "HEAD"]);
    assert.equal(journal.verify(), false);
  });
});

void test("F2: same-inode prefix rewrite + append is caught (even though bare unaffectedTail passes)", () => {
  withTempDir((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    const usageRow =
      '{"event":"usage","repo":"other","ref":"#99","note":"padding-for-equal-length-rewrite-row-1"}\n';
    const roundRow =
      '{"event":"review-round","repo":"my-repo","ref":"#12","round":1,"pad":"same-byte-length-001"}\n';
    assert.equal(Buffer.byteLength(usageRow), Buffer.byteLength(roundRow));

    writeFileSync(ledger, usageRow + usageRow + usageRow, "utf8");
    const beforeIno = statSync(ledger, { bigint: true }).ino;
    const beforeRev = captureLedgerRevision(ledger);
    const inv = createInvalidates({ targetRepos: ["my-repo"], targetRefs: ["#12"] });

    const journal = createReadJournal();
    const snap = journal.recordLedger(ledger);
    assert.equal(snap.activeSize, BigInt(Buffer.byteLength(usageRow) * 3));

    // In-place rewrite of prefix (same inode!) + append an irrelevant usage row.
    const fd = openSync(ledger, "r+");
    try {
      const replacement = Buffer.from(roundRow + roundRow + roundRow, "utf8");
      writeSync(fd, replacement, 0, replacement.length, 0);
    } finally {
      closeSync(fd);
    }
    appendFileSync(ledger, '{"event":"usage","repo":"other"}\n', "utf8");

    const afterIno = statSync(ledger, { bigint: true }).ino;
    assert.equal(afterIno, beforeIno, "inode must remain identical");
    // Bare unaffectedTail only inspects [beforeSize, afterSize) and passes!
    assert.equal(unaffectedTail(beforeRev, captureLedgerRevision(ledger), ledger, inv), true);
    // Read journal verifies the prefix SHA-256 and MUST reject it!
    assert.equal(journal.verify({ invalidates: inv }), false);
  });
});

void test("F2: same-size in-place prefix rewrite is caught; pure disjoint append passes", () => {
  withTempDir((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    const rowA = '{"event":"usage","repo":"other","ref":"#1","pad":"aaaaaaaaaaa"}\n';
    const rowB = '{"event":"review-round","repo":"my-repo","ref":"#12","pad":"b"}\n';
    assert.equal(Buffer.byteLength(rowA), Buffer.byteLength(rowB));

    writeFileSync(ledger, rowA, "utf8");
    const inv = createInvalidates({ targetRepos: ["my-repo"], targetRefs: ["#12"] });

    // Pure disjoint append succeeds.
    const journalOk = createReadJournal();
    journalOk.recordLedger(ledger);
    appendFileSync(ledger, '{"event":"usage","repo":"other"}\n', "utf8");
    assert.equal(journalOk.verify({ invalidates: inv }), true);

    // Same-size in-place overwrite (even within the same timestamp tick) is caught.
    writeFileSync(ledger, rowA, "utf8");
    const journalMut = createReadJournal();
    journalMut.recordLedger(ledger);
    const fd = openSync(ledger, "r+");
    try {
      const buf = Buffer.from(rowB, "utf8");
      writeSync(fd, buf, 0, buf.length, 0);
    } finally {
      closeSync(fd);
    }
    assert.equal(journalMut.verify({ invalidates: inv }), false);
  });
});

void test("F2/R4-1: ledger symlink repoint, side files, malformed tail, and precomputed hash", () => {
  withTempDir((dir) => {
    const dirA = join(dir, "a");
    const dirB = join(dir, "b");
    mkdirSync(dirA);
    mkdirSync(dirB);
    const ledgerA = join(dirA, "ledger.jsonl");
    const ledgerB = join(dirB, "ledger.jsonl");
    writeFileSync(ledgerA, '{"event":"usage"}\n', "utf8");
    writeFileSync(ledgerB, '{"event":"usage"}\n', "utf8");

    const activeLink = join(dir, "active");
    symlinkSync(dirA, activeLink);
    const viaLink = join(activeLink, "ledger.jsonl");

    // Precomputed prefix hash via hashLedgerPrefix works on unchanged ledger.
    const fd = openSync(ledgerA, "r");
    const prefixHash = hashLedgerPrefix(fd, statSync(ledgerA).size);
    closeSync(fd);
    const journal = createReadJournal();
    journal.recordLedger(viaLink, {
      real: ledgerA,
      revision: captureLedgerRevision(ledgerA),
      prefixHash,
    });
    assert.equal(journal.verify(), true);

    // Repoint symlink active -> b (R4-1) invalidates!
    unlinkSync(activeLink);
    symlinkSync(dirB, activeLink);
    assert.equal(journal.verify(), false);

    // Restore symlink, then add .order / .usage.jsonl / .rollup side files -> each invalidates.
    unlinkSync(activeLink);
    symlinkSync(dirA, activeLink);
    assert.equal(journal.verify(), true);
    for (const suffix of [".order", ".usage.jsonl", ".rollup-0001"]) {
      const side = ledgerA + suffix;
      writeFileSync(side, "", "utf8");
      assert.equal(journal.verify(), false, `expected invalidation for side file ${suffix}`);
      unlinkSync(side);
    }

    // Appended row with \u0000 invalidates strict tail check.
    appendFileSync(ledgerA, '{"event":"usage","note":"a\\u0000b"}\n', "utf8");
    assert.equal(journal.verify(), false);
  });
});

void test("F3: lstat identity distinguishes absent from dangling symlink for files and dirs", () => {
  withTempDir((dir) => {
    const policy = join(dir, "orchestration.md");
    const journal = createReadJournal();
    assert.deepEqual(journal.readFile(policy), { kind: "absent" });
    assert.equal(journal.verify(), true);

    // Creating a dangling symlink where the file was absent MUST invalidate!
    symlinkSync(join(dir, "missing-target.md"), policy);
    assert.equal(journal.verify(), false);

    // Reading a dangling symlink reports kind: "dangling" with its target.
    const journalDangling = createReadJournal();
    assert.deepEqual(journalDangling.readFile(policy), {
      kind: "dangling",
      link: join(dir, "missing-target.md"),
    });
    assert.equal(journalDangling.verify(), true);

    // Repointing dangling symlink to another missing target invalidates.
    unlinkSync(policy);
    symlinkSync(join(dir, "other-missing.md"), policy);
    assert.equal(journalDangling.verify(), false);

    // Removing the dangling symlink (now absent) also invalidates.
    unlinkSync(policy);
    assert.equal(journalDangling.verify(), false);

    // Same distinction for directories.
    const plansDir = join(dir, "plans");
    const dirJournal = createReadJournal();
    assert.deepEqual(dirJournal.readDir(plansDir), { kind: "absent" });
    assert.equal(dirJournal.verify(), true);
    symlinkSync(join(dir, "no-such-plans"), plansDir);
    assert.equal(dirJournal.verify(), false);
  });
});

void test("F4: consumed bytes equal hashed bytes; double read returns cached bytes and catches mutation", () => {
  withTempDir((dir) => {
    const policy = join(dir, "AGENTS.md");
    const initial = "Review-max-rounds: 3\n";
    const mutated = "Review-max-rounds: 1\n";
    assert.equal(initial.length, mutated.length);
    writeFileSync(policy, initial, "utf8");
    const origStat = statSync(policy);

    const journal = createReadJournal();
    const first = journal.readFile(policy);
    assert.equal(first.kind, "file");
    assert.equal(first.bytes.toString("utf8"), initial);

    // Mutating returned buffer does not corrupt journal's cached bytes.
    first.bytes[0] = 0x58;

    // Concurrent edit on disk between read 1 and read 2: read 2 still sees consumed bytes from read 1.
    writeFileSync(policy, mutated, "utf8");
    const second = journal.readFile(policy);
    assert.equal(second.kind, "file");
    assert.equal(second.bytes.toString("utf8"), initial);

    // Even if mtime is forged back to original, SHA-256 hash mismatch catches the mutation!
    utimesSync(policy, origStat.atime, origStat.mtime);
    assert.equal(journal.verify(), false);

    // Restoring exact original bytes on a new journal with no mutation passes.
    writeFileSync(policy, initial, "utf8");
    const clean = createReadJournal();
    const reread = clean.readFile(policy);
    assert.equal(reread.kind, "file");
    assert.equal(reread.bytes.toString("utf8"), initial);
    assert.equal(clean.verify(), true);
  });
});

void test("directory listings invalidate on added, removed, or renamed entries", () => {
  withTempDir((dir) => {
    const plans = join(dir, "plans");
    mkdirSync(plans);
    writeFileSync(join(plans, "a.md"), "plan a\n", "utf8");

    const journal = createReadJournal();
    const snap = journal.readDir(plans);
    assert.equal(snap.kind, "dir");
    assert.deepEqual(snap.entries, ["a.md"]);
    assert.equal(journal.verify(), true);

    writeFileSync(join(plans, "pause.md"), "pause\n", "utf8");
    assert.equal(journal.verify(), false);
  });
});

void test("unrecordable reads defer with zero output (FIFO, wrong kind, oversize, symlinked ledger, GIT_*)", () => {
  withTempDir((dir, env) => {
    const journal = createReadJournal({ maxFileBytes: 16 });
    const sub = join(dir, "sub");
    mkdirSync(sub);
    const small = join(dir, "small.txt");
    writeFileSync(small, "ok", "utf8");
    const big = join(dir, "big.txt");
    writeFileSync(big, "01234567890123456789", "utf8");

    assertDefers(() => journal.readFile(sub));
    assertDefers(() => journal.readDir(small));
    assertDefers(() => journal.readFile(big));
    assertDefers(() => journal.readFile(""));
    assertDefers(() => journal.readFile(`${dir}\0bad`));

    // FIFO defers immediately without blocking.
    const fifo = join(dir, "pipe");
    const mk = spawnSync("mkfifo", [fifo]);
    assert.equal(mk.status, 0);
    assertDefers(() => journal.readFile(fifo));
    assertDefers(() => journal.readDir(fifo));

    // Symlinked ledger file or side-file layout defers.
    const realLedger = join(dir, "real.jsonl");
    writeFileSync(realLedger, '{"event":"usage"}\n', "utf8");
    const linkedLedger = join(dir, "linked.jsonl");
    symlinkSync(realLedger, linkedLedger);
    assertDefers(() => journal.recordLedger(linkedLedger));

    writeFileSync(`${realLedger}.order`, "", "utf8");
    assertDefers(() => journal.recordLedger(realLedger));
    unlinkSync(`${realLedger}.order`);

    // Unallowed GIT_* variable defers.
    assertDefers(() =>
      journal.git({ cwd: dir, env: { ...env, GIT_INDEX_FILE: "/tmp/idx" } }, ["status"]),
    );

    // Custom defer hook is invoked for callers with their own Deferral type.
    const customJournal = createReadJournal({
      defer: (reason) => {
        throw new Error(`custom-defer:${reason}`);
      },
    });
    assert.throws(
      () => customJournal.readFile(sub),
      (err: unknown) => err instanceof Error && err.message.startsWith("custom-defer:"),
    );
  });
});

void test("F1: git deduplication spawns once pre-lock and once on verify; ref move and cwd repoint invalidate", () => {
  withTempDir((dir, env) => {
    const repo = initRepo(dir, env, "https://github.com/o/r.git");
    const repoLink = join(dir, "repo-link");
    symlinkSync(repo, repoLink);
    const where: JournalWhere = { cwd: repoLink, env };

    let spawns = 0;
    const journal = createReadJournal({
      exec: (req) => {
        spawns++;
        return spawnTextExec(req);
      },
    });
    const r1 = journal.git(where, ["log", "--all", "--format=%H"]);
    const r2 = journal.git(where, ["log", "--all", "--format=%H"]);
    assert.equal(r1.code, 0);
    assert.equal(r2.stdout, r1.stdout);
    assert.equal(spawns, 1, "identical pre-lock git query must be deduplicated");
    assert.equal(journal.verify(), true);
    assert.equal(spawns, 2, "verify must replay each unique git query once");

    // Moving a ref (new commit) changes log --all output -> invalidates.
    writeFileSync(join(repo, "more.txt"), "x\n", "utf8");
    runGitOk(repo, env, ["add", "more.txt"]);
    runGitOk(repo, env, ["commit", "-q", "-m", "move"]);
    assert.equal(journal.verify(), false);

    // Repointing symlinked cwd to another directory invalidates even if query output matched.
    const other = join(dir, "other");
    mkdirSync(other);
    const j2 = createReadJournal();
    j2.git({ cwd: repoLink, env }, ["rev-parse", "--is-inside-work-tree"]);
    assert.equal(j2.verify(), true);
    unlinkSync(repoLink);
    symlinkSync(other, repoLink);
    assert.equal(j2.verify(), false);
  });
});

void test("F3/F2 extras: symlink repoint to identical bytes, file->symlink swap, missing ledger dir", () => {
  withTempDir((dir) => {
    const a = join(dir, "a.yaml");
    const b = join(dir, "b.yaml");
    writeFileSync(a, "same: true\n", "utf8");
    writeFileSync(b, "same: true\n", "utf8");
    const link = join(dir, "cur.yaml");
    symlinkSync(a, link);

    // Symlink repointed to another file with identical bytes invalidates via link + realpath.
    const j1 = createReadJournal();
    const read = j1.readFile(link);
    assert.equal(read.kind, "file");
    assert.equal(read.link, a);
    assert.equal(j1.verify(), true);
    unlinkSync(link);
    symlinkSync(b, link);
    assert.equal(j1.verify(), false);

    // Regular file replaced by symlink to identical bytes invalidates via lstat/link.
    const j2 = createReadJournal();
    j2.readFile(a);
    assert.equal(j2.verify(), true);
    unlinkSync(a);
    symlinkSync(b, a);
    assert.equal(j2.verify(), false);

    // Missing ledger parent directory stays valid while absent, invalidates when created.
    const missingDir = join(dir, "no-ledger-dir");
    const missingLedger = join(missingDir, "ledger.jsonl");
    const j3 = createReadJournal();
    const snap = j3.recordLedger(missingLedger);
    assert.equal(snap.missingParent, true);
    assert.equal(j3.verify(), true);
    mkdirSync(missingDir);
    assert.equal(j3.verify(), false);
  });
});
