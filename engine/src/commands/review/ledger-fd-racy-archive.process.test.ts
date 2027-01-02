// Regression tests for full-file hashing of racy historical archives > 2 MiB (Refs #618).
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import fs, {
  closeSync,
  mkdtempSync,
  openSync,
  rmSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createInvalidates, createLedgerRecorder } from "./entry-e1.ts";
import { anchorArchive, stampOf } from "./ledger-fd.ts";

const TWO_MIB = 2 * 1024 * 1024;
const GAP_OFFSET = 8192;
const pull = "github.com/acme/orchard#7";
const invalidates = createInvalidates({ targetRepos: ["orchard"], targetRefs: [pull] });
const usageRow = `${JSON.stringify({ event: "usage", repo: "other", ref: "#99" })}\n`;

function withTemp(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "ledger-fd-racy-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function overwriteAt(path: string, position: number, text: string): void {
  const fd = openSync(path, "r+");
  try {
    writeSync(fd, Buffer.from(text), 0, Buffer.byteLength(text), position);
  } finally {
    closeSync(fd);
  }
}

function patched<K extends "lstatSync" | "fstatSync">(
  name: K,
  make: (real: (typeof fs)[K]) => (typeof fs)[K],
  run: () => void,
): void {
  const real = fs[name];
  fs[name] = make(real);
  syncBuiltinESMExports();
  try {
    run();
  } finally {
    fs[name] = real;
    syncBuiltinESMExports();
  }
}

function withKeptStat(saved: fs.BigIntStats, run: () => void): void {
  const keepStat = <T extends typeof fs.lstatSync | typeof fs.fstatSync>(real: T): T =>
    ((...args: unknown[]) => {
      const st = (real as (...a: unknown[]) => fs.BigIntStats | fs.Stats)(...args);
      if (typeof st.ino === "bigint" && st.ino === saved.ino) return saved;
      return st;
    }) as T;
  patched("lstatSync", keepStat, () => patched("fstatSync", keepStat, run));
}

void test("anchorArchive detects gap rewrite in racy archive > 2 MiB with unchanged stamp", () => {
  withTemp((dir) => {
    const archive = join(dir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, Buffer.alloc(TWO_MIB + 65536, 0x61));
    const saved = fs.lstatSync(archive, { bigint: true });
    const exp = stampOf(saved);

    const before = anchorArchive(archive, exp);
    overwriteAt(archive, GAP_OFFSET, "Z");
    utimesSync(archive, Number(saved.atimeNs) / 1e9, Number(saved.mtimeNs) / 1e9);

    let after: unknown;
    withKeptStat(saved, () => {
      after = anchorArchive(archive, exp);
    });
    assert.notDeepEqual(after, before);
    assert.equal(typeof before, "string");
    assert.equal(typeof after, "string");
  });
});

void test("LedgerRecorder.verify rejects gap rewrite in racy archive > 2 MiB", () => {
  withTemp((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    const archive = `${ledger}.archive-0000000000000001`;
    writeFileSync(archive, Buffer.alloc(TWO_MIB + 65536, 0x61));
    writeFileSync(ledger, usageRow);
    const saved = fs.lstatSync(archive, { bigint: true });

    const recorder = createLedgerRecorder();
    recorder.scanLedger(ledger, (view) => {
      for (const _chunk of view.readActiveChunks()) {
        // Drain active stream.
      }
    });

    overwriteAt(archive, GAP_OFFSET, "Z");
    utimesSync(archive, Number(saved.atimeNs) / 1e9, Number(saved.mtimeNs) / 1e9);

    withKeptStat(saved, () => {
      assert.equal(recorder.verify({ invalidates }), false);
    });
  });
});

void test("unmodified racy archive > 2 MiB keeps identical anchor and passes verify", () => {
  withTemp((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    const archive = `${ledger}.archive-0000000000000001`;
    writeFileSync(archive, Buffer.alloc(TWO_MIB + 65536, 0x62));
    writeFileSync(ledger, usageRow);
    const exp = stampOf(fs.lstatSync(archive, { bigint: true }));

    const first = anchorArchive(archive, exp);
    const second = anchorArchive(archive, exp);
    assert.equal(typeof first, "string");
    assert.equal(first, second);

    const recorder = createLedgerRecorder();
    recorder.scanLedger(ledger, (view) => {
      for (const _chunk of view.readActiveChunks()) {
        // Drain active stream.
      }
    });
    assert.equal(recorder.verify({ invalidates }), true);
  });
});

for (const [label, size] of [
  ["exact 2 MiB", TWO_MIB],
  ["2 MiB + 1 byte", TWO_MIB + 1],
] as const) {
  void test(`boundary (${label}): anchorArchive detects gap rewrite at offset ${GAP_OFFSET}`, () => {
    withTemp((dir) => {
      const archive = join(dir, "ledger.jsonl.archive-0000000000000001");
      writeFileSync(archive, Buffer.alloc(size, 0x63));
      const saved = fs.lstatSync(archive, { bigint: true });
      const exp = stampOf(saved);

      const before = anchorArchive(archive, exp);
      overwriteAt(archive, GAP_OFFSET, "Z");
      utimesSync(archive, Number(saved.atimeNs) / 1e9, Number(saved.mtimeNs) / 1e9);

      let after: unknown;
      withKeptStat(saved, () => {
        after = anchorArchive(archive, exp);
      });
      assert.notDeepEqual(after, before);
      assert.equal(typeof before, "string");
      assert.equal(typeof after, "string");
    });
  });
}
