import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { deferralReason } from "../shared/result.ts";
import {
  captureLedgerRevision,
  createReadJournal,
  hashLedgerPrefix,
  type JournalWhere,
} from "./entry-e1.ts";

function withTempDir(run: (dir: string, env: Record<string, string>) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-read-journal-r1-"));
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

function runGitOk(cwd: string, env: Record<string, string>, args: readonly string[]): void {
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

void test("R1-F1: precomputed prefix hash after in-place repair on >256 KiB ledger fails even >2.2 s later", () => {
  withTempDir((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    const rowA = '{"event":"usage","repo":"other","ref":"#99","pad":"aaaaaaaaaaaaaaaaaaaaaaaaa"}\n';
    const rowB = '{"event":"review-round","repo":"my-repo","ref":"#12","pad":"bbbbbbbbbbbbbbbb"}\n';
    assert.equal(Buffer.byteLength(rowA), Buffer.byteLength(rowB));
    // Exceed DEFAULT_TAIL_MAX_BYTES (256 KiB).
    const count = 4_000;
    assert.ok(Buffer.byteLength(rowA) * count > 262_144);
    writeFileSync(ledger, rowA.repeat(count), "utf8");

    // Caller hashes the file before an in-place ledger repair.
    const fd = openSync(ledger, "r");
    const staleHash = hashLedgerPrefix(fd, statSync(ledger).size);
    closeSync(fd);

    // Concurrent ledger repair overwrites prefix bytes in-place before revision capture.
    const rw = openSync(ledger, "r+");
    try {
      const replacement = Buffer.from(rowB.repeat(3), "utf8");
      writeSync(rw, replacement, 0, replacement.length, 0);
    } finally {
      closeSync(rw);
    }
    const revAfterRepair = captureLedgerRevision(ledger);

    const journal = createReadJournal();
    journal.recordLedger(ledger, {
      real: ledger,
      revision: revAfterRepair,
      prefixHash: staleHash,
    });

    // At once: must be false.
    assert.equal(journal.verify(), false);

    // 2.2 s later (outside the 2 s racy-stat window): MUST still be false!
    const origNow = Date.now;
    Date.now = () => origNow() + 2_500;
    try {
      assert.equal(journal.verify(), false);
    } finally {
      Date.now = origNow;
    }
  });
});

void test("R1-F2: second recordLedger call with changed archive revision must defer", () => {
  withTempDir((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    writeFileSync(ledger, '{"event":"usage"}\n', "utf8");
    const fd = openSync(ledger, "r");
    const prefixHash = hashLedgerPrefix(fd, statSync(ledger).size);
    closeSync(fd);
    const revWithoutArchive = captureLedgerRevision(ledger);

    const journal = createReadJournal();
    journal.recordLedger(ledger, {
      real: ledger,
      revision: revWithoutArchive,
      prefixHash,
    });

    // An archive appears with the same active file hash.
    const archive = `${ledger}.archive-0000000000000001`;
    writeFileSync(archive, '{"event":"review-round","repo":"my-repo","ref":"#12"}\n', "utf8");
    const revWithArchive = captureLedgerRevision(ledger);

    // Passing a different full revision MUST defer instead of silently keeping revWithoutArchive.
    assertDefers(() =>
      journal.recordLedger(ledger, {
        real: ledger,
        revision: revWithArchive,
        prefixHash,
      }),
    );

    // Also test stamp change on an existing archive.
    const j2 = createReadJournal();
    j2.recordLedger(ledger, { real: ledger, revision: revWithArchive, prefixHash });
    writeFileSync(archive, '{"event":"review-round","repo":"my-repo","ref":"#12","n":2}\n', "utf8");
    const revArchiveEdited = captureLedgerRevision(ledger);
    assertDefers(() =>
      j2.recordLedger(ledger, { real: ledger, revision: revArchiveEdited, prefixHash }),
    );
    unlinkSync(archive);
  });
});

void test("R1-F3a: git() returns defensive copies of stdoutBytes", () => {
  withTempDir((dir, env) => {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    runGitOk(repo, env, ["init", "-q"]);
    runGitOk(repo, env, ["remote", "add", "origin", "https://github.com/o/r.git"]);
    const where: JournalWhere = { cwd: repo, env };

    const jCopy = createReadJournal();
    const first = jCopy.git(where, ["remote", "get-url", "--", "origin"]);
    const origByte0 = first.stdoutBytes[0];
    first.stdoutBytes[0] = 0x58;
    const second = jCopy.git(where, ["remote", "get-url", "--", "origin"]);
    assert.equal(second.stdoutBytes[0], origByte0);
    assert.equal(jCopy.verify(), true);
  });
});

void test("R1-F3b: git() revalidates stderr and text when code and stdout match", () => {
  withTempDir((dir, env) => {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    runGitOk(repo, env, ["init", "-q"]);
    const where: JournalWhere = { cwd: repo, env };

    // Two broken configs: both exit 128 with empty stdout, differing only in stderr/text line number.
    const cfg = join(repo, ".git", "config");
    writeFileSync(cfg, "[core]\n\tbad line here\n", "utf8");
    const jErr = createReadJournal();
    const err1 = jErr.git(where, ["config", "--list"]);
    assert.equal(err1.code, 128);
    assert.equal(err1.stdout, "");
    assert.ok(err1.stderr.includes("line 2"), `unexpected stderr: ${err1.stderr}`);

    writeFileSync(cfg, "[core]\n# pad1\n# pad2\n# pad3\n\tbad line here\n", "utf8");
    assert.equal(jErr.verify(), false);
  });
});

void test("R1: readLedger binds consumed activeBytes to prefixHash and respects maxLedgerBytes", () => {
  withTempDir((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    const content = '{"event":"usage","note":"bound-read"}\n';
    writeFileSync(ledger, content, "utf8");

    const journal = createReadJournal();
    const first = journal.readLedger(ledger);
    assert.equal(first.missingParent, false);
    assert.equal(first.activeBytes.toString("utf8"), content);

    // Mutating returned activeBytes must not corrupt cached read or verify().
    first.activeBytes[0] = 0x58;
    writeFileSync(ledger, '{"event":"review-round","ref":"#12"}\n', "utf8");
    const second = journal.readLedger(ledger);
    assert.equal(second.activeBytes.toString("utf8"), content);
    assert.equal(journal.verify(), false);

    // Oversize active ledger defers cleanly.
    const smallJournal = createReadJournal({ maxLedgerBytes: 8 });
    assertDefers(() => smallJournal.readLedger(ledger));
  });
});

void test("R1: journal closes after verify() so later reads cannot escape revalidation", () => {
  withTempDir((dir, env) => {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    runGitOk(repo, env, ["init", "-q"]);
    const file = join(dir, "policy.md");
    writeFileSync(file, "Review-max-rounds: 3\n", "utf8");
    const ledger = join(dir, "ledger.jsonl");
    writeFileSync(ledger, '{"event":"usage"}\n', "utf8");

    const journal = createReadJournal();
    journal.readFile(file);
    assert.equal(journal.verify(), true);

    assertDefers(() => journal.readFile(file));
    assertDefers(() => journal.readDir(dir));
    assertDefers(() => journal.git({ cwd: repo, env }, ["rev-parse", "--show-toplevel"]));
    assertDefers(() => journal.recordLedger(ledger));
    assertDefers(() => journal.readLedger(ledger));
  });
});
