import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ReadJournal } from "../commands/review/entry-e1.ts";
import type { Git } from "../commands/review/refs.ts";
import { MAX_MISSING_OBJECTS, objectProbe } from "./select-objects.ts";

const oidFor = (i: number): string => i.toString(16).padStart(40, "0");

function makeFixture(): { root: string; objects: string; git: Git } {
  const root = mkdtempSync(join(tmpdir(), "select-objects-"));
  const objects = join(root, "objects");
  mkdirSync(objects, { recursive: true });
  const git: Git = (args) => {
    if (args[0] === "rev-parse") {
      const stdout = objects + "\n";
      return {
        code: 0,
        stdout,
        stderr: "",
        text: stdout,
        stdoutBytes: Buffer.from(stdout),
      };
    }
    if (args[0] === "cat-file") {
      return { code: 1, stdout: "", stderr: "", text: "", stdoutBytes: Buffer.alloc(0) };
    }
    throw new Error(`unexpected git args: ${args.join(" ")}`);
  };
  return { root, objects, git };
}

await test("tracks up to MAX_MISSING_OBJECTS distinct misses and deduplicates at boundary", () => {
  const { root, git } = makeFixture();
  try {
    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal);
    for (let i = 0; i < MAX_MISSING_OBJECTS; i++) {
      assert.equal(probe(oidFor(i)), false);
    }
    // Duplicate of an already-tracked missing OID does not hit the cap.
    assert.equal(probe(oidFor(0)), false);
    assert.equal(journal.verify(), true);
    // One more distinct missing OID defers.
    assert.throws(() => probe(oidFor(MAX_MISSING_OBJECTS)), {
      message: "too many missing Git objects",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("detects concurrent loose object arrival after a miss", () => {
  const { root, objects, git } = makeFixture();
  try {
    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal);
    const oid = oidFor(42);
    assert.equal(probe(oid), false);
    assert.equal(journal.verify(), true);
    const fanout = join(objects, oid.slice(0, 2));
    mkdirSync(fanout, { recursive: true });
    writeFileSync(join(fanout, oid.slice(2)), "arrived");
    assert.equal(journal.verify(), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("detects loose object appearing through a symlinked fanout directory", () => {
  const { root, objects, git } = makeFixture();
  try {
    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal);
    const oid = oidFor(0xab);
    assert.equal(probe(oid), false);
    assert.equal(journal.verify(), true);
    const target = join(root, "target");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, oid.slice(2)), "arrived-via-symlink");
    symlinkSync(target, join(objects, oid.slice(0, 2)));
    assert.equal(journal.verify(), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
