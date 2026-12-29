import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import {
  appendFileSync,
  closeSync,
  openSync,
  renameSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import test from "node:test";

import { watchReads } from "../../../tooling/parity/ledger-read-watch.ts";
import { fixture, jsonLine } from "../../../tooling/parity/select-journal-fixture.ts";
import { selectInvalidates } from "../../commands-routing/select-tail.ts";
import { createReadJournal } from "./entry-e1.ts";

const usage = jsonLine({ event: "usage", pad: "x".repeat(1000) });
const padded = (mib: number) => usage.repeat(Math.ceil((mib * 1024 * 1024) / usage.length));

function journal(ledger: string) {
  const snapshot = createReadJournal();
  snapshot.scanLedger(ledger, (scan) => {
    for (const chunk of scan.readActiveChunks()) assert.ok(chunk.length > 0);
  });
  return snapshot;
}

const invalidates = selectInvalidates({
  repo: "orchard",
  ref: "github.com/acme/orchard#7",
  assets: new Map(),
  runIds: ["run-1"],
});
const receipt = (id: string, run: string) => ({
  event: "select-receipt",
  repo: "orchard",
  ref: `github.com-acme-orchard#${id}`,
  run_id: run,
  ref_identity: {
    version: 1,
    kind: "pr",
    authority: "github.com",
    repo_path: "acme/orchard",
    item_id: id,
  },
});
const other = receipt("8", "run-2");

function pwriteByte(path: string, position: number, byte: string): void {
  const fd = openSync(path, "r+");
  try {
    writeSync(fd, Buffer.from(byte), 0, 1, position);
  } finally {
    closeSync(fd);
  }
}

for (const size of [1, 3, 33]) {
  void test(`ReadJournal checks active rewrites and truncation at ${size} MiB`, () =>
    fixture((b) => {
      const original = padded(size);
      writeFileSync(b.ledger, original);
      const rewrite = journal(b.ledger);
      writeFileSync(b.ledger, original.replaceAll("xxxx", "yyyy"));
      assert.equal(rewrite.verify({ invalidates }), false);
      const truncate = journal(b.ledger);
      truncateSync(b.ledger, 1);
      assert.equal(truncate.verify({ invalidates }), false);
      writeFileSync(b.ledger, original);
      const regrow = journal(b.ledger);
      pwriteByte(b.ledger, 4096 + 100, "Z");
      appendFileSync(b.ledger, jsonLine(other));
      assert.equal(regrow.verify({ invalidates }), false);
      writeFileSync(b.ledger, original);
      const replaced = journal(b.ledger);
      writeFileSync(b.ledger + ".next", original);
      renameSync(b.ledger + ".next", b.ledger);
      assert.equal(replaced.verify({ invalidates }), false);
    }));
}

for (const size of [1, 3]) {
  void test(`ReadJournal rejects a racy archive rewrite and truncation at ${size} MiB`, () =>
    fixture((b) => {
      const archive = b.ledger + ".archive-0000000000000001";
      const original = padded(size);
      writeFileSync(archive, original);
      const rewrite = journal(b.ledger);
      writeFileSync(archive, original.replace("xxxx", "yyyy"));
      assert.equal(rewrite.verify(), false);
      const truncate = journal(b.ledger);
      truncateSync(archive, 1);
      assert.equal(truncate.verify(), false);
    }));
}

void test("a 33 MiB active ledger hashes the whole active prefix and appended tail", () =>
  fixture((b) => {
    const initial = padded(33);
    writeFileSync(b.ledger, initial);
    const snapshot = journal(b.ledger);
    const append = jsonLine(other);
    appendFileSync(b.ledger, append);
    let bytes = 0;
    let maxRead = 0;
    assert.equal(
      watchReads(
        b.ledger,
        (n) => {
          bytes += n;
          if (n > maxRead) maxRead = n;
        },
        () => snapshot.verify({ invalidates }),
      ),
      true,
    );
    assert.equal(bytes, initial.length + append.length);
    assert.ok(maxRead <= 64 * 1024, `expected bounded chunk reads, got ${maxRead}`);
    for (const row of [receipt("7", "run-2"), receipt("8", "run-1"), { event: "capacity" }]) {
      const before = journal(b.ledger);
      appendFileSync(b.ledger, jsonLine(row));
      assert.equal(before.verify({ invalidates }), false);
    }
    const rollup = journal(b.ledger);
    writeFileSync(b.ledger + ".rollup-0000000000000001", "");
    assert.equal(rollup.verify({ invalidates }), false);
  }));
