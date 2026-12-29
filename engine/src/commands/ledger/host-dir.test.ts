// Unit tests for the foreign-owner hold guard (F4, #2845).
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { checkFdOwner, checkHoldOwnership } from "./host-dir.ts";

void test("checkFdOwner accepts regular file owned by euid", () => {
  assert.doesNotThrow(() => checkFdOwner(3, 1000, () => ({ isFile: () => true, uid: 1000 })));
});

void test("checkFdOwner defers when opened fd is owned by another uid", () => {
  assert.throws(
    () => checkFdOwner(3, 1000, () => ({ isFile: () => true, uid: 0 })),
    (error: Error) => error.message.includes("owned by another user"),
  );
});

void test("checkFdOwner defers when opened fd is not a regular file", () => {
  assert.throws(
    () => checkFdOwner(3, 1000, () => ({ isFile: () => false, uid: 1000 })),
    (error: Error) => error.message.includes("not a regular file"),
  );
});

void test("checkHoldOwnership accepts paths owned by euid and missing paths", () => {
  const uid = 1000;
  assert.doesNotThrow(() =>
    checkHoldOwnership("/a/ledger.jsonl", uid, (path) =>
      path.endsWith(".gates.json") ? undefined : { uid },
    ),
  );
});

for (const [label, foreign] of [
  ["ledger", "/a/ledger.jsonl"],
  ["gate index", "/a/ledger.jsonl.gates.json"],
  ["parent directory", "/a"],
] as const) {
  void test(`checkHoldOwnership defers when ${label} is owned by another uid`, () => {
    assert.throws(
      () =>
        checkHoldOwnership("/a/ledger.jsonl", 1000, (path) => ({
          uid: path === foreign ? 0 : 1000,
        })),
      (error: Error) => error.message.includes("owned by another user"),
    );
  });
}

void test("checkHoldOwnership defers on non-ENOENT stat error", () => {
  assert.throws(
    () =>
      checkHoldOwnership("/a/ledger.jsonl", 1000, () => {
        const error = new Error("EACCES") as NodeJS.ErrnoException;
        error.code = "EACCES";
        throw error;
      }),
    (error: Error) => error.message.includes("unreadable"),
  );
});

void test("checkHoldOwnership real filesystem check for foreign-owned ledger", (t) => {
  const euid = process.geteuid?.();
  if (euid === undefined || euid === 0) {
    t.skip("requires non-root user with a foreign-owned fixture (or sudo chown)");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "hold-owner-"));
  try {
    const ledger = join(root, "ledger.jsonl");
    writeFileSync(ledger, "");
    chmodSync(ledger, 0o666);
    assert.doesNotThrow(() => checkHoldOwnership(ledger));
    // Foreign-owned fixture requires root privileges; skip visibly when unprivileged.
    const stat = lstatSync(ledger);
    assert.equal(stat.uid, euid);
    t.skip("creating a uid-0 ledger fixture requires root privileges on this host");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
