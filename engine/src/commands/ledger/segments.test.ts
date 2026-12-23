// A rotation at each step of a read: the reader opens the active file, lists the folder and looks at
// the active name again. It must see every row once or defer, never miss or repeat a segment.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";

import { ledgerSegments } from "./store.ts";

/** Reads a ledger of one archive and one active row while another writer rotates it once, right
 *  before the first `call`. */
function during(call: "openSync" | "readdirSync" | "lstatSync" | "readSync"): string[] {
  const folder = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "segments-")));
  const real = join(folder, "ledger.jsonl");
  fs.writeFileSync(`${real}.archive-0000000000000001`, "1\n");
  fs.writeFileSync(real, "2\n");
  const original = fs[call] as (...args: unknown[]) => unknown;
  let rotated = false;
  mock.method(fs, call, (...args: unknown[]) => {
    // The layout probes look at other names first.
    if (!rotated && (call !== "lstatSync" || args[0] === real)) {
      rotated = true;
      fs.renameSync(real, `${real}.archive-0000000000000002`);
      fs.writeFileSync(real, "3\n");
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    return ledgerSegments(real);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

void test("a rotation before the active file is opened is read whole", () => {
  assert.deepEqual(during("openSync"), ["1\n", "2\n", "3\n"]);
});

for (const call of ["readdirSync", "lstatSync"] as const)
  void test(`a rotation before ${call} defers`, () => {
    assert.throws(() => during(call), { message: "ledger rotated while reading" });
  });

void test("a rotation after the snapshot reads the segments as they were", () => {
  assert.deepEqual(during("readSync"), ["1\n", "2\n"]);
});

void test("a ledger that outgrows the limit while it is read defers", () => {
  const folder = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "segments-")));
  const real = join(folder, "ledger.jsonl");
  const limit = 32 * 1024 * 1024;
  fs.writeFileSync(real, Buffer.alloc(limit, "\n"));
  try {
    assert.equal(ledgerSegments(real)[0]?.length, limit, "the limit itself is read");
    // Whichever call reads the bytes, another writer appends right before it.
    for (const call of ["readFileSync", "readSync"] as const) {
      const original = fs[call] as (...args: unknown[]) => unknown;
      mock.method(fs, call, (...args: unknown[]) => {
        if (fs.statSync(real).size === limit) fs.appendFileSync(real, "{}\n");
        return original(...args);
      });
    }
    syncBuiltinESMExports();
    assert.throws(() => ledgerSegments(real), { message: "ledger is too large to read" });
    assert.equal(fs.statSync(real).size, limit + 3);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
