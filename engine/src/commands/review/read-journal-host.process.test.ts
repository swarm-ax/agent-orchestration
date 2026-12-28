import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { deferralReason } from "../shared/result.ts";
import { createReadJournal } from "./entry-e1.ts";

function withTemp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ao-rj-host-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertDefers(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.notEqual(deferralReason(caught), undefined, `expected deferral, got: ${String(caught)}`);
}

void test("L19: readFile/readDir absent<->dangling, symlinks, target inode, policy change-and-restore, FIFO, oversize, relative", () => {
  withTemp((dir) => {
    const [fileA, fileB, link, missing] = [
      join(dir, "a.md"),
      join(dir, "b.md"),
      join(dir, "cur.md"),
      join(dir, "missing.md"),
    ];
    writeFileSync(fileA, "same-bytes\n");
    writeFileSync(fileB, "same-bytes\n");

    const j1 = createReadJournal();
    assert.deepEqual(j1.readFile(missing), { kind: "absent" });
    symlinkSync(join(dir, "no-target"), missing);
    assert.equal(j1.verify(), false);

    const j2 = createReadJournal();
    assert.deepEqual(j2.readFile(missing), { kind: "dangling", link: join(dir, "no-target") });
    unlinkSync(missing);
    assert.equal(j2.verify(), false);

    symlinkSync(fileA, link);
    const j3 = createReadJournal();
    assert.equal(j3.readFile(link).kind, "file");
    unlinkSync(link);
    symlinkSync(fileB, link);
    assert.equal(j3.verify(), false);

    const j4 = createReadJournal();
    assert.equal(j4.readFile(fileA).kind, "file");
    unlinkSync(fileA);
    symlinkSync(fileB, fileA);
    assert.equal(j4.verify(), false);
    unlinkSync(fileA);
    writeFileSync(fileA, "same-bytes\n");

    unlinkSync(link);
    symlinkSync(fileA, link);
    const j5 = createReadJournal();
    assert.equal(j5.readFile(link).kind, "file");
    const tmp = join(dir, "tmp.md");
    writeFileSync(tmp, "same-bytes\n");
    renameSync(tmp, fileA);
    assert.equal(j5.verify(), false);

    // Policy change-and-restore (d69ff6cd3 scenario) and preserved-mtime rewrite.
    const policy = join(dir, "AGENTS.md");
    const orig = '## Orchestration\n\n- Repo-name: orchard\n- Review-options: {"max_rounds":1}\n';
    const edited = '## Orchestration\n\n- Repo-name: orchard\n- Review-options: {"max_rounds":9}\n';
    writeFileSync(policy, orig);
    const st0 = statSync(policy);
    const j6 = createReadJournal();
    assert.equal(j6.readFile(policy).kind, "file");
    writeFileSync(policy, edited);
    const second = j6.readFile(policy);
    assert.equal(second.kind, "file");
    assert.equal(second.bytes.toString("utf8"), orig, "second read must return cached bytes");
    utimesSync(policy, st0.atime, st0.mtime);
    assert.equal(j6.verify(), false);

    const plans = join(dir, "plans");
    mkdirSync(plans);
    writeFileSync(join(plans, "a.md"), "a");
    const j7 = createReadJournal();
    const dSnap = j7.readDir(plans);
    assert.equal(dSnap.kind, "dir");
    assert.deepEqual(dSnap.entries, ["a.md"]);
    writeFileSync(join(plans, "pause.md"), "pause");
    assert.equal(j7.verify(), false);
    const j7b = createReadJournal();
    assert.equal(j7b.readDir(plans).kind, "dir");
    unlinkSync(join(plans, "pause.md"));
    assert.equal(j7b.verify(), false);
    const j7c = createReadJournal();
    assert.equal(j7c.readDir(plans).kind, "dir");
    renameSync(join(plans, "a.md"), join(plans, "b.md"));
    assert.equal(j7c.verify(), false);

    const fifo = join(dir, "pipe");
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    const jLim = createReadJournal({ maxFileBytes: 8 });
    assertDefers(() => jLim.readFile(fifo));
    assertDefers(() => jLim.readDir(fifo));
    assertDefers(() => jLim.readFile(fileA));
    assertDefers(() => jLim.readFile("relative/path.md"));
    assertDefers(() => jLim.readDir("relative/dir"));
    // Failed read poisons the journal so verify() fails closed.
    assert.equal(jLim.verify(), false);
  });
});

void test("G20a: readFile reports symlink: false under a symlinked parent and symlink: true for a symlink leaf", () => {
  withTemp((dir) => {
    const realState = join(dir, "real-state");
    const otherState = join(dir, "other-state");
    const linkState = join(dir, "link-state");
    mkdirSync(realState);
    mkdirSync(otherState);
    writeFileSync(join(realState, "t3.json"), '{"ok":true}\n');
    writeFileSync(join(otherState, "t3.json"), '{"ok":true}\n');
    symlinkSync(realState, linkState);

    const viaParent = join(linkState, "t3.json");
    const jParent = createReadJournal();
    const readParent = jParent.readFile(viaParent);
    assert.equal(readParent.kind, "file");
    assert.equal(readParent.symlink, false);
    assert.equal(jParent.verify(), true);

    const jRetarget = createReadJournal();
    const readRetarget = jRetarget.readFile(viaParent);
    assert.equal(readRetarget.kind, "file");
    assert.equal(readRetarget.symlink, false);
    unlinkSync(linkState);
    symlinkSync(otherState, linkState);
    assert.equal(jRetarget.verify(), false);

    const leafLink = join(realState, "leaf-link.json");
    symlinkSync(join(otherState, "t3.json"), leafLink);
    const jLeaf = createReadJournal();
    const readLeaf = jLeaf.readFile(leafLink);
    assert.equal(readLeaf.kind, "file");
    assert.equal(readLeaf.symlink, true);
    assert.equal(jLeaf.verify(), true);
  });
});

void test("L19b: verify() lstat-first fast path skips rehash on stable stamp and rereads when racy, skewed, or changed", () => {
  withTemp((dir) => {
    const target = join(dir, "assets.yaml");
    const link = join(dir, "assets-link.yaml");
    writeFileSync(target, "version: 1\n");
    symlinkSync(target, link);

    // 1. Stable stamp (>= 2 s old, no clock skew): skips reopen + rehash for regular file and symlink.
    const origNow = Date.now;
    Date.now = () => origNow() + 3_000;
    try {
      const rehashed: string[] = [];
      const jStable = createReadJournal();
      assert.equal(jStable.readFile(target).kind, "file");
      assert.equal(jStable.readFile(link).kind, "file");
      assert.equal(jStable.verify({ onFileRehash: (p) => rehashed.push(p) }), true);
      assert.deepEqual(rehashed, [], "stable >=2s stamps must skip reopen+rehash");

      // 2. Changed stamp on previously stable file: must NOT skip; rereads and returns false.
      const jChanged = createReadJournal();
      assert.equal(jChanged.readFile(target).kind, "file");
      const st = statSync(target);
      writeFileSync(target, "version: 2\n");
      utimesSync(target, st.atime, st.mtime);
      const changedHits: string[] = [];
      assert.equal(jChanged.verify({ onFileRehash: (p) => changedHits.push(p) }), false);
      assert.deepEqual(changedHits, [target]);
    } finally {
      Date.now = origNow;
    }

    // 3. Racy stamp (< 2 s old): must reread and verify full SHA-256.
    writeFileSync(target, "version: 3\n");
    const racyHits: string[] = [];
    const jRacy = createReadJournal();
    assert.equal(jRacy.readFile(target).kind, "file");
    assert.equal(jRacy.verify({ onFileRehash: (p) => racyHits.push(p) }), true);
    assert.deepEqual(racyHits, [target]);

    // 4. Clock skew (now < ctimeNs): must reread instead of taking fast path.
    Date.now = () => origNow() - 5_000;
    try {
      const skewHits: string[] = [];
      const jSkew = createReadJournal();
      assert.equal(jSkew.readFile(target).kind, "file");
      assert.equal(jSkew.verify({ onFileRehash: (p) => skewHits.push(p) }), true);
      assert.deepEqual(skewHits, [target]);
    } finally {
      Date.now = origNow;
    }
  });
});

void test("L21(b,d): post-verify reads/addCheck defer, addCheck failure fails closed, defensive copies, scanLedger delegation", () => {
  withTemp((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    const file = join(dir, "policy.md");
    const plans = join(dir, "plans");
    mkdirSync(plans);
    writeFileSync(ledger, '{"event":"usage"}\n');
    writeFileSync(file, "Review-max-rounds: 3\n");
    writeFileSync(join(plans, "a.md"), "a");

    const jA = createReadJournal();
    jA.scanLedger(ledger, (v) => {
      for (const _ of v.readActiveChunks()) {
        // drain
      }
    });
    let ok = true;
    jA.addCheck(() => ok);
    assert.equal(jA.verify(), true);
    ok = false;
    assert.equal(jA.verify(), false);
    assertDefers(() => jA.readFile(file));
    assertDefers(() => jA.readDir(plans));
    assertDefers(() => jA.scanLedger(ledger, () => undefined));
    assertDefers(() => jA.addCheck(() => true));

    const jDup = createReadJournal();
    jDup.scanLedger(ledger, (v) => {
      for (const _ of v.readActiveChunks()) {
        // drain
      }
    });
    assertDefers(() => jDup.scanLedger(ledger, () => undefined));
    assert.equal(jDup.verify(), false);

    const jD = createReadJournal();
    const f1 = jD.readFile(file);
    assert.equal(f1.kind, "file");
    f1.bytes[0] = 0x58;
    const f2 = jD.readFile(file);
    assert.equal(f2.kind, "file");
    assert.equal(f2.bytes.toString("utf8"), readFileSync(file, "utf8"));

    const d1 = jD.readDir(plans);
    assert.equal(d1.kind, "dir");
    (d1.entries as string[]).push("injected.md");
    const d2 = jD.readDir(plans);
    assert.equal(d2.kind, "dir");
    assert.deepEqual(d2.entries, ["a.md"]);
    assert.equal(jD.verify(), true);
  });
});

void test("a leaf of '/', '.' or '..' defers instead of following a symlink", () => {
  withTemp((dir) => {
    const link = join(dir, "link");
    symlinkSync(join(dir, "nowhere"), link);
    for (const leaf of ["/", "/.", "/.."]) {
      const j = createReadJournal();
      assertDefers(() => j.readDir(link + leaf));
      assert.equal(j.verify(), false);
      assertDefers(() => createReadJournal().readFile(link + leaf));
    }
    assert.equal(createReadJournal().readDir("/").kind, "dir");
  });
});

void test("an unreadable file or directory defers", () => {
  withTemp((dir) => {
    const [file, sub] = [join(dir, "f.md"), join(dir, "sub")];
    writeFileSync(file, "x");
    mkdirSync(sub);
    chmodSync(file, 0o000);
    chmodSync(sub, 0o000);
    try {
      assertDefers(() => createReadJournal().readFile(file));
      assertDefers(() => createReadJournal().readDir(sub));
    } finally {
      chmodSync(sub, 0o700);
    }
  });
});

void test("deferWrites fails verify() while verifySnapshot() checks real files, checks, and racy large archives", () => {
  withTemp((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    const archive = `${ledger}.archive-0000000000000001`;
    const file = join(dir, "policy.md");
    writeFileSync(ledger, '{"event":"usage"}');
    writeFileSync(archive, '{"event":"usage","pad":"1234567890"}\n');
    writeFileSync(file, "Review-max-rounds: 3\n");

    let racyLargeHits = 0;
    const j = createReadJournal({ maxRacyArchiveHashBytes: 8 });
    assert.equal(j.readFile(file).kind, "file");
    j.scanLedger(
      ledger,
      (v) => {
        for (const _ of v.readActiveChunks()) {
          // drain
        }
      },
      {
        onRacyLargeArchive: () => {
          racyLargeHits++;
          j.deferWrites();
        },
      },
    );
    assert.equal(racyLargeHits, 1);
    assert.equal(j.verify(), false);
    assert.equal(j.verifySnapshot(), true);

    writeFileSync(archive, '{"event":"usage","pad":"0987654321"}\n');
    assert.equal(j.verifySnapshot(), false);
    assertDefers(() => j.deferWrites());
  });
});
