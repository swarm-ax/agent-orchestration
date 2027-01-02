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

function makeFixture(opts?: {
  types?: ReadonlyMap<string, string>;
  respond?: (oids: string[]) => { code: number; stdout: string };
}): { root: string; objects: string; git: Git; calls: string[][] } {
  const root = mkdtempSync(join(tmpdir(), "select-objects-"));
  const objects = join(root, "objects");
  mkdirSync(objects, { recursive: true });
  const calls: string[][] = [];
  const git: Git = (args, input) => {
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
    if (args[0] === "cat-file" && args[1] === "--batch-check=%(objectname) %(objecttype)") {
      assert.ok(input !== undefined, "expected stdin for batch-check");
      const oids = Buffer.from(input).toString("utf8").trimEnd().split("\n");
      calls.push(oids);
      const reply = opts?.respond?.(oids) ?? {
        code: 0,
        stdout: oids.map((oid) => `${oid} ${opts?.types?.get(oid) ?? "missing"}\n`).join(""),
      };
      return {
        code: reply.code,
        stdout: reply.stdout,
        stderr: "",
        text: reply.stdout,
        stdoutBytes: Buffer.from(reply.stdout),
      };
    }
    throw new Error(`unexpected git args: ${args.join(" ")}`);
  };
  return { root, objects, git, calls };
}

await test("batches up to MAX_MISSING_OBJECTS distinct misses in one git call and deduplicates at boundary", () => {
  const { root, git, calls } = makeFixture();
  try {
    const oids = Array.from({ length: MAX_MISSING_OBJECTS }, (_, i) => oidFor(i));
    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal, () => oids);
    for (const oid of oids) {
      assert.equal(probe(oid), false);
    }
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.length, MAX_MISSING_OBJECTS);
    // Duplicate of an already-tracked missing OID does not hit the cap or invoke git.
    assert.equal(probe(oidFor(0)), false);
    assert.equal(calls.length, 1);
    assert.equal(journal.verify(), true);
    // One more distinct missing OID defers.
    assert.throws(() => probe(oidFor(MAX_MISSING_OBJECTS)), {
      message: "too many missing Git objects",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("recognizes commit, tree, blob, and tag objects in a mixed batch", () => {
  const types = new Map<string, string>([
    [oidFor(1), "commit"],
    [oidFor(2), "tree"],
    [oidFor(3), "blob"],
    [oidFor(4), "tag"],
  ]);
  const { root, git, calls } = makeFixture({ types });
  try {
    const oids = [oidFor(0), oidFor(1), oidFor(2), oidFor(3), oidFor(4), oidFor(5)];
    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal, () => oids);
    assert.equal(probe(oidFor(0)), false);
    assert.equal(probe(oidFor(1)), true);
    assert.equal(probe(oidFor(2)), true);
    assert.equal(probe(oidFor(3)), true);
    assert.equal(probe(oidFor(4)), true);
    assert.equal(probe(oidFor(5)), false);
    assert.equal(calls.length, 1);
    assert.equal(journal.verify(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("speculative extras beyond MAX_MISSING_OBJECTS defer only if actually queried", () => {
  const { root, git, calls } = makeFixture();
  try {
    const oids = Array.from({ length: MAX_MISSING_OBJECTS + 1 }, (_, i) => oidFor(i));
    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal, () => oids);
    // Checking the first MAX_MISSING_OBJECTS succeeds even though the extra candidate was in the batch.
    for (let i = 0; i < MAX_MISSING_OBJECTS; i++) {
      assert.equal(probe(oidFor(i)), false);
    }
    assert.equal(calls.length, 1);
    assert.equal(journal.verify(), true);
    // Actually querying the 1025th missing OID defers.
    assert.throws(() => probe(oidFor(MAX_MISSING_OBJECTS)), {
      message: "too many missing Git objects",
    });
    assert.equal(calls.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const [label, respond] of [
  ["non-zero exit", () => ({ code: 128, stdout: "" })],
  ["missing trailing newline", (oids: string[]) => ({ code: 0, stdout: `${oids[0]} missing` })],
  ["wrong line count", () => ({ code: 0, stdout: "\n" })],
  ["ambiguous output", (oids: string[]) => ({ code: 0, stdout: `${oids[0]} ambiguous\n` })],
  ["unexpected oid", () => ({ code: 0, stdout: `${oidFor(99)} missing\n` })],
  ["unknown object type", (oids: string[]) => ({ code: 0, stdout: `${oids[0]} symlink\n` })],
] as const) {
  await test(`batch-check defers on ${label}`, () => {
    const { root, git } = makeFixture({ respond });
    try {
      const journal = new ReadJournal();
      const probe = objectProbe(git, {}, journal);
      assert.throws(() => probe(oidFor(0)), { message: "Git object lookup failed" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

await test("does not invoke candidateOids until first probe call", () => {
  const { root, git, calls } = makeFixture();
  try {
    let called = false;
    const journal = new ReadJournal();
    objectProbe(git, {}, journal, () => {
      called = true;
      return [oidFor(1)];
    });
    assert.equal(called, false);
    assert.equal(calls.length, 0);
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
