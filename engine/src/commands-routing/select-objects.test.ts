import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ReadJournal } from "../commands/review/entry-e1.ts";
import type { Git } from "../commands/review/refs.ts";
import { objectProbe } from "./select-objects.ts";

const MAX_MISSING_OBJECTS = 1024;

const oidFor = (i: number): string => i.toString(16).padStart(40, "0");

function gitReply(code: number, stdout = "", stderr = ""): ReturnType<Git> {
  return { code, stdout, stderr, text: stdout, stdoutBytes: Buffer.from(stdout) };
}

function makeFixture(opts?: {
  types?: ReadonlyMap<string, string>;
  objectFormat?: { code: number; stdout: string };
  respond?: (oids: string[]) => { code: number; stdout: string; stderr?: string };
  catFileE?: (oid: string) => { code: number; stdout?: string; stderr?: string };
}): { root: string; objects: string; git: Git; calls: string[][]; catFileECalls: string[] } {
  const root = mkdtempSync(join(tmpdir(), "select-objects-"));
  const objects = join(root, "objects");
  mkdirSync(objects, { recursive: true });
  const calls: string[][] = [];
  const catFileECalls: string[] = [];
  const handleCatFileE = (oid: string) => {
    catFileECalls.push(oid);
    const reply = opts?.catFileE?.(oid);
    return gitReply(
      reply?.code ?? (opts?.types?.has(oid) === true ? 0 : 1),
      reply?.stdout ?? "",
      reply?.stderr ?? "",
    );
  };
  const git: Git = (args, input) => {
    if (args[0] === "rev-parse" && args[1] === "--show-object-format") {
      const reply = opts?.objectFormat ?? { code: 0, stdout: "sha1\n" };
      return gitReply(reply.code, reply.stdout);
    }
    if (args[0] === "rev-parse") return gitReply(0, objects + "\n");
    if (args[0] === "cat-file" && args[1] === "--batch-check=%(objectname)") {
      assert.ok(input !== undefined, "expected stdin for batch-check");
      const oids = Buffer.from(input).toString("utf8").trimEnd().split("\n");
      calls.push(oids);
      const reply = opts?.respond?.(oids) ?? {
        code: 0,
        stdout: oids
          .map((oid) => (opts?.types?.has(oid) === true ? `${oid}\n` : `${oid} missing\n`))
          .join(""),
      };
      return gitReply(reply.code, reply.stdout, reply.stderr ?? "");
    }
    if (args[0] === "cat-file" && args[1] === "-e") return handleCatFileE(args[2] ?? "");
    throw new Error(`unexpected git args: ${args.join(" ")}`);
  };
  return { root, objects, git, calls, catFileECalls };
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
  const { root, objects, git, calls } = makeFixture({ types });
  try {
    for (const oid of types.keys()) {
      const fanout = join(objects, oid.slice(0, 2));
      mkdirSync(fanout, { recursive: true });
      writeFileSync(join(fanout, oid.slice(2)), oid);
    }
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
    // Actually querying the 1025th missing OID defers without re-calling git.
    assert.throws(() => probe(oidFor(MAX_MISSING_OBJECTS)), {
      message: "too many missing Git objects",
    });
    assert.equal(calls.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("speculative batch misses do not consume loose slots or enter the journal", () => {
  const { root, objects, git, calls } = makeFixture();
  try {
    const skipped = Array.from({ length: MAX_MISSING_OBJECTS }, (_, i) => oidFor(10_000 + i));
    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal, () => [oidFor(1), oidFor(2), ...skipped]);
    assert.equal(probe(oidFor(1)), false);
    assert.equal(probe(oidFor(2)), false);
    assert.equal(calls.length, 1);
    // Mutating an unqueried speculative path does not invalidate the journal.
    const unqueried = oidFor(10_000);
    const unqueriedFanout = join(objects, unqueried.slice(0, 2));
    mkdirSync(unqueriedFanout, { recursive: true });
    writeFileSync(join(unqueriedFanout, unqueried.slice(2)), "unqueried-arrival");
    assert.equal(journal.verify(), true);
    // Querying 1,022 more distinct speculative misses succeeds in the same single batch.
    for (let i = 1; i <= MAX_MISSING_OBJECTS - 2; i++) {
      assert.equal(probe(oidFor(10_000 + i)), false);
    }
    assert.equal(calls.length, 1);
    assert.equal(journal.verify(), true);
    // A 1,025th queried miss defers.
    assert.throws(() => probe(oidFor(10_000 + MAX_MISSING_OBJECTS - 1)), {
      message: "too many missing Git objects",
    });
    assert.equal(calls.length, 1);
    // Mutating an actually queried path invalidates the journal.
    const queried = oidFor(1);
    const queriedFanout = join(objects, queried.slice(0, 2));
    mkdirSync(queriedFanout, { recursive: true });
    writeFileSync(join(queriedFanout, queried.slice(2)), "queried-arrival");
    assert.equal(journal.verify(), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("speculative batch miss conflict-defers if loose object appears before query", () => {
  const { root, objects, git, calls } = makeFixture();
  try {
    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal, () => [oidFor(1), oidFor(2)]);
    assert.equal(probe(oidFor(1)), false);
    const oid = oidFor(2);
    const fanout = join(objects, oid.slice(0, 2));
    mkdirSync(fanout, { recursive: true });
    writeFileSync(join(fanout, oid.slice(2)), "arrived-before-query");
    assert.throws(() => probe(oid), { message: "Git loose object appeared during lookup" });
    assert.equal(calls.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("speculative batch miss defers on ENOTDIR when queried", () => {
  const { root, objects, git, calls } = makeFixture();
  try {
    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal, () => [oidFor(1), oidFor(0xcd)]);
    assert.equal(probe(oidFor(1)), false);
    // Replace the fanout directory path with a regular file to trigger ENOTDIR on lstatSync.
    writeFileSync(join(objects, oidFor(0xcd).slice(0, 2)), "not-a-directory");
    assert.throws(() => probe(oidFor(0xcd)), { message: "Git loose object is not readable" });
    assert.equal(calls.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("batch caps at MAX_BATCH_OIDS and looks up overflow OIDs on demand", () => {
  const { root, git, calls } = makeFixture();
  try {
    const oids = Array.from({ length: 4096 + 5 }, (_, i) => oidFor(i));
    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal, () => oids);
    assert.equal(probe(oidFor(0)), false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.length, 4096);
    assert.equal(probe(oidFor(4096 + 2)), false);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.length, 1);
    assert.equal(journal.verify(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const [label, respond] of [
  ["non-zero exit", () => ({ code: 128, stdout: "" })],
  [
    "non-empty stderr",
    (oids: string[]) => ({
      code: 0,
      stdout: `${oids[0]} missing\n`,
      stderr: "error: packfile does not match index\n",
    }),
  ],
  ["missing trailing newline", (oids: string[]) => ({ code: 0, stdout: `${oids[0]} missing` })],
  ["wrong line count", () => ({ code: 0, stdout: "\n" })],
  ["ambiguous output", (oids: string[]) => ({ code: 0, stdout: `${oids[0]} ambiguous\n` })],
  ["unexpected oid", () => ({ code: 0, stdout: `${oidFor(99)} missing\n` })],
  ["unexpected trailing output", (oids: string[]) => ({ code: 0, stdout: `${oids[0]} symlink\n` })],
] as const) {
  await test(`batch-check falls back to singleLookup on ${label} (unique.length === 1)`, () => {
    const { root, git, calls, catFileECalls } = makeFixture({ respond });
    try {
      const journal = new ReadJournal();
      const probe = objectProbe(git, {}, journal);
      assert.equal(probe(oidFor(0)), false);
      assert.equal(probe(oidFor(1)), false);
      assert.equal(calls.length, 1);
      assert.deepEqual(catFileECalls, [oidFor(0), oidFor(1)]);
      assert.equal(journal.verify(), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

await test("F1 (#3840): singleLookup ignores stderr on exit 0 and exit 1, defers on exit 128", () => {
  const present = oidFor(0x01);
  const missingWarn = oidFor(0x02);
  const hardError = oidFor(0x03);
  const { root, git, calls, catFileECalls } = makeFixture({
    respond: () => ({ code: 0, stdout: "", stderr: "trace: simulated\n" }),
    catFileE: (oid) => {
      if (oid === present) return { code: 0, stderr: "warning: refname is ambiguous.\n" };
      if (oid === missingWarn) return { code: 1, stderr: "warning: refname is ambiguous.\n" };
      if (oid === hardError) return { code: 128, stderr: "fatal: corrupt repository\n" };
      return { code: 1, stderr: "" };
    },
  });
  try {
    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal);
    assert.equal(probe(present), true);
    assert.equal(probe(missingWarn), false);
    assert.throws(() => probe(hardError), { message: "Git object lookup failed" });
    assert.equal(calls.length, 1);
    assert.deepEqual(catFileECalls, [present, missingWarn, hardError]);
    assert.equal(journal.verify(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("F1 (#3840): verifyPresent conflict-defers on exit 1 with ambiguous-ref warning on stderr", () => {
  const oidPruned = oidFor(0x0a);
  const types = new Map<string, string>([[oidPruned, "blob"]]);
  const { root, git, calls, catFileECalls } = makeFixture({
    types,
    catFileE: () => ({ code: 1, stderr: "warning: refname is ambiguous.\n" }),
  });
  try {
    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal, () => [oidPruned]);
    assert.throws(() => probe(oidPruned), {
      message: "Git loose object disappeared during lookup",
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(catFileECalls, [oidPruned]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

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

for (const [label, objectFormat] of [
  ["non-zero exit", { code: 128, stdout: "" }],
  ["unknown format", { code: 0, stdout: "sha512\n" }],
  ["missing trailing newline", { code: 0, stdout: "sha1" }],
] as const) {
  await test(`objectProbe defers on unsupported object format: ${label}`, () => {
    const { root, git } = makeFixture({ objectFormat });
    try {
      const journal = new ReadJournal();
      assert.throws(() => objectProbe(git, {}, journal), {
        message: "unsupported Git object format",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

await test("defers on wrong-length or non-hex OID before invoking cat-file and skips invalid speculative extras", () => {
  const { root, git, calls } = makeFixture();
  try {
    const valid = oidFor(0xab);
    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal, () => [
      valid,
      valid.slice(0, 12),
      valid.toUpperCase(),
      "not-hex",
    ]);
    assert.equal(probe(valid), false);
    assert.deepEqual(calls, [[valid]]);
    for (const bad of [valid.slice(0, 12), valid.slice(0, 39), valid + "0", valid.toUpperCase()]) {
      assert.throws(() => probe(bad), { message: "unsupported Git object format" });
    }
    assert.equal(calls.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("F8: speculative loose present hit is revalidated when queried, and packed hit runs cat-file -e", () => {
  const oidLooseKept = oidFor(0x11);
  const oidLoosePruned = oidFor(0x22);
  const oidPacked = oidFor(0x33);
  const oidRepacked = oidFor(0x44);
  const oidError = oidFor(0x55);
  const types = new Map<string, string>([
    [oidLooseKept, "blob"],
    [oidLoosePruned, "blob"],
    [oidPacked, "blob"],
    [oidRepacked, "blob"],
    [oidError, "blob"],
  ]);
  const root = mkdtempSync(join(tmpdir(), "select-objects-f8-"));
  const objects = join(root, "objects");
  mkdirSync(objects, { recursive: true });
  const writeLoose = (oid: string) => {
    const dir = join(objects, oid.slice(0, 2));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, oid.slice(2)), "data");
  };
  writeLoose(oidLooseKept);
  writeLoose(oidLoosePruned);
  writeLoose(oidRepacked);
  writeLoose(oidError);
  const batchCalls: string[][] = [];
  const catFileECalls: string[] = [];
  const catFileECodes = new Map<string, number>([
    [oidPacked, 0],
    [oidRepacked, 0],
    [oidLoosePruned, 1],
    [oidError, 128],
  ]);
  const git: Git = (args, input) => {
    if (args[0] === "rev-parse" && args[1] === "--show-object-format") {
      return {
        code: 0,
        stdout: "sha1\n",
        stderr: "",
        text: "sha1\n",
        stdoutBytes: Buffer.from("sha1\n"),
      };
    }
    if (args[0] === "rev-parse") {
      const stdout = objects + "\n";
      return { code: 0, stdout, stderr: "", text: stdout, stdoutBytes: Buffer.from(stdout) };
    }
    if (args[0] === "cat-file" && args[1] === "--batch-check=%(objectname)") {
      assert.ok(input !== undefined);
      const oids = Buffer.from(input).toString("utf8").trimEnd().split("\n");
      batchCalls.push(oids);
      const stdout = oids.map((oid) => (types.has(oid) ? `${oid}\n` : `${oid} missing\n`)).join("");
      return { code: 0, stdout, stderr: "", text: stdout, stdoutBytes: Buffer.from(stdout) };
    }
    if (args[0] === "cat-file" && args[1] === "-e") {
      const oid = args[2] ?? "";
      catFileECalls.push(oid);
      const code = catFileECodes.get(oid) ?? 1;
      return { code, stdout: "", stderr: "", text: "", stdoutBytes: Buffer.alloc(0) };
    }
    throw new Error(`unexpected git args: ${args.join(" ")}`);
  };
  try {
    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal, () => [
      oidLooseKept,
      oidLoosePruned,
      oidPacked,
      oidRepacked,
      oidError,
    ]);
    assert.equal(probe(oidLooseKept), true);
    assert.equal(catFileECalls.length, 0);
    // Packed object (loose absent at batch time) is never cached as packed; it runs cat-file -e.
    assert.equal(probe(oidPacked), true);
    assert.deepEqual(catFileECalls, [oidPacked]);
    assert.equal(batchCalls.length, 1);
    // prune-packed removes loose copy, cat-file -e returns 0 -> true.
    unlinkSync(join(objects, oidRepacked.slice(0, 2), oidRepacked.slice(2)));
    assert.equal(probe(oidRepacked), true);
    assert.deepEqual(catFileECalls, [oidPacked, oidRepacked]);
    // Prune the unreferenced loose object before its row is queried -> conflict defer.
    unlinkSync(join(objects, oidLoosePruned.slice(0, 2), oidLoosePruned.slice(2)));
    assert.throws(() => probe(oidLoosePruned), {
      message: "Git loose object disappeared during lookup",
    });
    assert.deepEqual(catFileECalls, [oidPacked, oidRepacked, oidLoosePruned]);
    // Non-1 exit from cat-file -e defers with lookup failed.
    unlinkSync(join(objects, oidError.slice(0, 2), oidError.slice(2)));
    assert.throws(() => probe(oidError), {
      message: "Git object lookup failed",
    });
    assert.deepEqual(catFileECalls, [oidPacked, oidRepacked, oidLoosePruned, oidError]);
    assert.equal(batchCalls.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("F8: object pruned between batch-check and lstat is not inferred as packed (extra and requested)", () => {
  for (const mode of ["extra", "requested"] as const) {
    const oidKept = oidFor(0x61);
    const oidPruned = oidFor(0x62);
    const root = mkdtempSync(join(tmpdir(), `select-objects-f8-race-${mode}-`));
    const objects = join(root, "objects");
    mkdirSync(objects, { recursive: true });
    const writeLoose = (oid: string) => {
      const dir = join(objects, oid.slice(0, 2));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, oid.slice(2)), "data");
    };
    writeLoose(oidKept);
    writeLoose(oidPruned);
    const batchCalls: string[][] = [];
    const catFileECalls: string[] = [];
    const git: Git = (args, input) => {
      if (args[0] === "rev-parse" && args[1] === "--show-object-format") {
        return {
          code: 0,
          stdout: "sha1\n",
          stderr: "",
          text: "sha1\n",
          stdoutBytes: Buffer.from("sha1\n"),
        };
      }
      if (args[0] === "rev-parse") {
        const stdout = objects + "\n";
        return { code: 0, stdout, stderr: "", text: stdout, stdoutBytes: Buffer.from(stdout) };
      }
      if (args[0] === "cat-file" && args[1] === "--batch-check=%(objectname)") {
        assert.ok(input !== undefined);
        const oids = Buffer.from(input).toString("utf8").trimEnd().split("\n");
        batchCalls.push(oids);
        const stdout = oids.map((oid) => `${oid}\n`).join("");
        // Simulate git prune --expire=now removing oidPruned between batch-check and recordPresent's lstat.
        unlinkSync(join(objects, oidPruned.slice(0, 2), oidPruned.slice(2)));
        return { code: 0, stdout, stderr: "", text: stdout, stdoutBytes: Buffer.from(stdout) };
      }
      if (args[0] === "cat-file" && args[1] === "-e") {
        const oid = args[2] ?? "";
        catFileECalls.push(oid);
        return { code: 1, stdout: "", stderr: "", text: "", stdoutBytes: Buffer.alloc(0) };
      }
      throw new Error(`unexpected git args: ${args.join(" ")}`);
    };
    try {
      const journal = new ReadJournal();
      const probe = objectProbe(git, {}, journal, () =>
        mode === "extra" ? [oidKept, oidPruned] : [oidPruned],
      );
      if (mode === "extra") {
        assert.equal(probe(oidKept), true);
        assert.throws(() => probe(oidPruned), {
          message: "Git loose object disappeared during lookup",
        });
      } else {
        assert.throws(() => probe(oidPruned), {
          message: "Git loose object disappeared during lookup",
        });
      }
      assert.deepEqual(catFileECalls, [oidPruned]);
      assert.equal(batchCalls.length, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

await test("F1: failing speculative batch discards partial results, falls back to cat-file -e, and avoids retrying the batch", () => {
  const oidReq = oidFor(0x71);
  const oidLoose = oidFor(0x72);
  const oidBad = oidFor(0x73);
  const oidOther = oidFor(0x74);
  const root = mkdtempSync(join(tmpdir(), "select-objects-f1-fallback-"));
  const objects = join(root, "objects");
  mkdirSync(objects, { recursive: true });
  const looseDir = join(objects, oidLoose.slice(0, 2));
  mkdirSync(looseDir, { recursive: true });
  writeFileSync(join(looseDir, oidLoose.slice(2)), "loose");
  const batchCalls: string[][] = [];
  const catFileECalls: string[] = [];
  const git: Git = (args, input) => {
    if (args[0] === "rev-parse" && args[1] === "--show-object-format") {
      return {
        code: 0,
        stdout: "sha1\n",
        stderr: "",
        text: "sha1\n",
        stdoutBytes: Buffer.from("sha1\n"),
      };
    }
    if (args[0] === "rev-parse") {
      const stdout = objects + "\n";
      return { code: 0, stdout, stderr: "", text: stdout, stdoutBytes: Buffer.from(stdout) };
    }
    if (args[0] === "cat-file" && args[1] === "--batch-check=%(objectname)") {
      assert.ok(input !== undefined);
      const oids = Buffer.from(input).toString("utf8").trimEnd().split("\n");
      batchCalls.push(oids);
      // Valid lines for oidReq and oidLoose, followed by a corrupt line for oidBad.
      const stdout = `${oidReq} missing\n${oidLoose}\n${oidBad} garbage\n${oidOther} missing\n`;
      return { code: 0, stdout, stderr: "", text: stdout, stdoutBytes: Buffer.from(stdout) };
    }
    if (args[0] === "cat-file" && args[1] === "-e") {
      const oid = args[2] ?? "";
      catFileECalls.push(oid);
      if (oid === oidLoose) {
        return { code: 0, stdout: "", stderr: "", text: "", stdoutBytes: Buffer.alloc(0) };
      }
      if (oid === oidBad) {
        return {
          code: 1,
          stdout: "",
          stderr: "error: packfile is corrupt\n",
          text: "",
          stdoutBytes: Buffer.alloc(0),
        };
      }
      return { code: 1, stdout: "", stderr: "", text: "", stdoutBytes: Buffer.alloc(0) };
    }
    throw new Error(`unexpected git args: ${args.join(" ")}`);
  };
  try {
    const journal = new ReadJournal();
    const probe = objectProbe(git, {}, journal, () => [oidReq, oidLoose, oidBad, oidOther]);
    // Requested missing OID succeeds via cat-file -e fallback.
    assert.equal(probe(oidReq), false);
    assert.equal(batchCalls.length, 1);
    assert.deepEqual(catFileECalls, [oidReq]);
    // Partial results were discarded: oidLoose and oidOther go via cat-file -e, never retrying batch-check.
    assert.equal(probe(oidLoose), true);
    assert.equal(probe(oidOther), false);
    assert.equal(batchCalls.length, 1);
    assert.deepEqual(catFileECalls, [oidReq, oidLoose, oidOther]);
    // F1 (#3840): cat-file -e exit 1 with stderr warning matches base (false).
    assert.equal(probe(oidBad), false);
    assert.equal(batchCalls.length, 1);
    assert.deepEqual(catFileECalls, [oidReq, oidLoose, oidOther, oidBad]);
    assert.equal(journal.verify(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
