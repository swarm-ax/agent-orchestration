import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";

import { ReadJournal } from "../commands/review/entry-e1.ts";
import { objectProbe } from "./select-objects.ts";

async function stablePack(path: string): Promise<void> {
  const ready = lstatSync(path).ctimeMs + 2001;
  for (let i = 0; i < 25 && Date.now() < ready; i++) await setTimeout(100);
}

await test("F7: SHA-256 repo defers on 40-char prefix OID and tracks full 64-char OID arrival", () => {
  const root = mkdtempSync(join(tmpdir(), "select-objects-sha256-"));
  try {
    const git: Parameters<typeof objectProbe>[0] = (args, input) => {
      const r = spawnSync("git", args, { cwd: root, input, encoding: null });
      const stdoutBytes = Buffer.from(r.stdout);
      const stdout = stdoutBytes.toString("utf8");
      return {
        code: r.status ?? -1,
        stdout,
        stderr: Buffer.from(r.stderr).toString("utf8"),
        text: stdout,
        stdoutBytes,
      };
    };
    const init = git(["init", "--object-format=sha256"]);
    assert.equal(init.code, 0);
    rmSync(join(root, ".git", "objects", "pack"), { recursive: true, force: true });
    const file = join(root, "blob.txt");
    writeFileSync(file, "concurrent-sha256-object\n");
    const fullOid = git(["hash-object", file]).stdout.trim();
    assert.equal(fullOid.length, 64);
    const prefix40 = fullOid.slice(0, 40);

    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal);
    assert.throws(() => probe(prefix40), { message: "unsupported Git object format" });

    assert.equal(probe(fullOid), false);
    assert.equal(journal.verify(), true);
    const written = git(["hash-object", "-w", file]);
    assert.equal(written.code, 0);
    assert.equal(written.stdout.trim(), fullOid);
    assert.equal(journal.verify(), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("F8: git prune --expire=now between batch and query defers on pruned loose object while packed object stays present", async () => {
  const root = mkdtempSync(join(tmpdir(), "select-objects-prune-"));
  try {
    const git: Parameters<typeof objectProbe>[0] = (args, input) => {
      const r = spawnSync("git", args, { cwd: root, input, encoding: null });
      const stdoutBytes = Buffer.from(r.stdout);
      const stdout = stdoutBytes.toString("utf8");
      return {
        code: r.status ?? -1,
        stdout,
        stderr: Buffer.from(r.stderr).toString("utf8"),
        text: stdout,
        stdoutBytes,
      };
    };
    assert.equal(git(["init"]).code, 0);
    writeFileSync(join(root, "a.txt"), "first\n");
    writeFileSync(join(root, "b.txt"), "unreferenced-to-prune\n");
    writeFileSync(join(root, "packed.txt"), "packed-object\n");
    const oidA = git(["hash-object", "-w", "a.txt"]).stdout.trim();
    const oidB = git(["hash-object", "-w", "b.txt"]).stdout.trim();
    const oidPacked = git(["hash-object", "-w", "packed.txt"]).stdout.trim();
    const packDir = join(root, ".git", "objects", "pack");
    mkdirSync(packDir, { recursive: true });
    assert.equal(
      git(["pack-objects", "-q", ".git/objects/pack/base"], Buffer.from(oidPacked + "\n")).code,
      0,
    );
    assert.equal(git(["prune-packed"]).code, 0);
    await stablePack(packDir);

    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal, () => [oidA, oidB, oidPacked]);
    assert.equal(probe(oidA), true);
    assert.equal(git(["prune", "--expire=now"]).code, 0);
    assert.equal(git(["cat-file", "-e", oidB]).code, 1);
    assert.throws(() => probe(oidB), {
      message: "Git loose object disappeared during lookup",
    });
    assert.equal(probe(oidPacked), true);
    assert.equal(journal.verify(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("F8: git prune --expire=now between batch-check and lstat does not infer packed presence", () => {
  for (const mode of ["extra", "requested"] as const) {
    const root = mkdtempSync(join(tmpdir(), `select-objects-prune-race-${mode}-`));
    try {
      const rawGit = (args: readonly string[], input?: Uint8Array) => {
        const r = spawnSync("git", args, { cwd: root, input, encoding: null });
        const stdoutBytes = Buffer.from(r.stdout);
        const stdout = stdoutBytes.toString("utf8");
        return {
          code: r.status ?? -1,
          stdout,
          stderr: Buffer.from(r.stderr).toString("utf8"),
          text: stdout,
          stdoutBytes,
        };
      };
      assert.equal(rawGit(["init"]).code, 0);
      assert.equal(rawGit(["config", "user.email", "test@example.com"]).code, 0);
      assert.equal(rawGit(["config", "user.name", "Test"]).code, 0);
      writeFileSync(join(root, "a.txt"), "referenced\n");
      assert.equal(rawGit(["add", "a.txt"]).code, 0);
      assert.equal(rawGit(["commit", "-m", "keep a"]).code, 0);
      const oidA = rawGit(["rev-parse", "HEAD:a.txt"]).stdout.trim();
      writeFileSync(join(root, "b.txt"), "unreferenced-to-prune-mid-batch\n");
      const oidB = rawGit(["hash-object", "-w", "b.txt"]).stdout.trim();
      rmSync(join(root, ".git", "objects", "pack"), { recursive: true, force: true });

      let pruned = false;
      const git: Parameters<typeof objectProbe>[0] = (args, input) => {
        const res = rawGit(args, input);
        if (!pruned && args[0] === "cat-file" && args[1] === "--batch-check=%(objectname)") {
          pruned = true;
          assert.equal(rawGit(["prune", "--expire=now"]).code, 0);
        }
        return res;
      };

      const journal = new ReadJournal();
      const probe = objectProbe(git, {}, journal, () => (mode === "extra" ? [oidA, oidB] : [oidB]));
      if (mode === "extra") {
        assert.equal(probe(oidA), true);
      }
      assert.throws(() => probe(oidB), {
        message: "Git loose object disappeared during lookup",
      });
      assert.equal(rawGit(["cat-file", "-e", oidB]).code, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

await test("F8: git prune-packed between batch and query still returns true via cat-file -e", async () => {
  const root = mkdtempSync(join(tmpdir(), "select-objects-prune-packed-"));
  try {
    const git: Parameters<typeof objectProbe>[0] = (args, input) => {
      const r = spawnSync("git", args, { cwd: root, input, encoding: null });
      const stdoutBytes = Buffer.from(r.stdout);
      const stdout = stdoutBytes.toString("utf8");
      return {
        code: r.status ?? -1,
        stdout,
        stderr: Buffer.from(r.stderr).toString("utf8"),
        text: stdout,
        stdoutBytes,
      };
    };
    assert.equal(git(["init"]).code, 0);
    writeFileSync(join(root, "a.txt"), "first\n");
    writeFileSync(join(root, "c.txt"), "loose-then-prune-packed\n");
    const oidA = git(["hash-object", "-w", "a.txt"]).stdout.trim();
    const oidC = git(["hash-object", "-w", "c.txt"]).stdout.trim();
    const packDir = join(root, ".git", "objects", "pack");
    mkdirSync(packDir, { recursive: true });
    assert.equal(
      git(["pack-objects", "-q", ".git/objects/pack/base"], Buffer.from(oidC + "\n")).code,
      0,
    );
    await stablePack(packDir);

    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal, () => [oidA, oidC]);
    assert.equal(probe(oidA), true);
    assert.equal(git(["prune-packed"]).code, 0);
    assert.equal(
      lstatSync(join(root, ".git", "objects", oidC.slice(0, 2), oidC.slice(2)), {
        throwIfNoEntry: false,
      }),
      undefined,
    );
    assert.equal(probe(oidC), true);
    assert.equal(journal.verify(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("truncated pack file falls back to cat-file -e (exit 1 -> false, matching base)", async () => {
  const root = mkdtempSync(join(tmpdir(), "select-truncated-pack-"));
  try {
    const git: Parameters<typeof objectProbe>[0] = (args, input) => {
      const r = spawnSync("git", args, { cwd: root, input, encoding: null });
      const stdoutBytes = Buffer.from(r.stdout);
      const stdout = stdoutBytes.toString("utf8");
      return {
        code: r.status ?? -1,
        stdout,
        stderr: Buffer.from(r.stderr).toString("utf8"),
        text: stdout,
        stdoutBytes,
      };
    };
    assert.equal(git(["init"]).code, 0);
    writeFileSync(join(root, "p.txt"), "packed-to-truncate\n");
    const packed = git(["hash-object", "-w", "p.txt"]).stdout.trim();
    const packDir = join(root, ".git", "objects", "pack");
    mkdirSync(packDir, { recursive: true });
    assert.equal(
      git(["pack-objects", "-q", ".git/objects/pack/trunc"], Buffer.from(packed + "\n")).code,
      0,
    );
    assert.equal(git(["prune-packed"]).code, 0);
    const truncPack = readdirSync(packDir).find(
      (n) => n.startsWith("trunc-") && n.endsWith(".pack"),
    );
    assert.ok(truncPack !== undefined);
    const packPath = join(packDir, truncPack);
    chmodSync(packPath, 0o644);
    truncateSync(packPath, 0);
    await stablePack(packDir);

    const journal = new ReadJournal();
    const missingOid = "1".padStart(40, "0");
    const probe = objectProbe(git, {}, journal, () => [missingOid, packed]);
    // F1: speculative OID in truncated pack must not poison an unrelated missing OID.
    assert.equal(probe(missingOid), false);
    assert.equal(journal.verify(), true);
    // On base, `git cat-file -e <packed>` exits 1 with a stderr diagnostic on a truncated pack.
    assert.equal(git(["cat-file", "-e", packed]).code, 1);
    assert.equal(probe(packed), false);
    assert.equal(journal.verify(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("F1 (#3844): unreadable loose fanout dir lets healthy packed OID return true while missing OID in same fanout defers", async () => {
  const root = mkdtempSync(join(tmpdir(), "select-unreadable-fanout-"));
  let fanoutDir: string | undefined;
  try {
    const git: Parameters<typeof objectProbe>[0] = (args, input) => {
      const r = spawnSync("git", args, { cwd: root, input, encoding: null });
      const stdoutBytes = Buffer.from(r.stdout);
      const stdout = stdoutBytes.toString("utf8");
      return {
        code: r.status ?? -1,
        stdout,
        stderr: Buffer.from(r.stderr).toString("utf8"),
        text: stdout,
        stdoutBytes,
      };
    };
    assert.equal(git(["init"]).code, 0);
    writeFileSync(join(root, "h.txt"), "healthy-packed\n");
    const packed = git(["hash-object", "-w", "h.txt"]).stdout.trim();
    const packDir = join(root, ".git", "objects", "pack");
    mkdirSync(packDir, { recursive: true });
    assert.equal(
      git(["pack-objects", "-q", ".git/objects/pack/healthy"], Buffer.from(packed + "\n")).code,
      0,
    );
    assert.equal(git(["prune-packed"]).code, 0);
    fanoutDir = join(root, ".git", "objects", packed.slice(0, 2));
    mkdirSync(fanoutDir, { recursive: true });
    chmodSync(fanoutDir, 0o000);
    await stablePack(packDir);

    const journal = new ReadJournal();
    const missingOid = "1".padStart(40, "0");
    const missingInUnreadableFanout = packed.slice(0, 2) + "f".repeat(38);
    const probe = objectProbe(git, {}, journal, () => [
      missingOid,
      packed,
      missingInUnreadableFanout,
    ]);
    assert.equal(probe(missingOid), false);
    assert.equal(journal.verify(), true);
    // Healthy packed OID matches base (`git cat-file -e` exits 0 -> true) even with unreadable loose fanout dir.
    assert.equal(git(["cat-file", "-e", packed]).code, 0);
    assert.equal(probe(packed), true);
    assert.equal(journal.verify(), true);
    // Counterexample: sealing a missing OID in the unreadable fanout dir still defers because absence cannot be proven.
    assert.throws(() => probe(missingInUnreadableFanout), {
      message: "Git loose object is not readable",
    });
  } finally {
    if (fanoutDir !== undefined) chmodSync(fanoutDir, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});
