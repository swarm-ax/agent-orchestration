// A rotation at each step of a read: the reader opens the active file, lists the folder and looks at
// the active name again. It must see every row once or defer, never miss or repeat a segment.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";

import { ledgerLines, streamLedgerLines } from "./reader.ts";

const texts = (real: string): string[] => [...ledgerLines(real)].map((line) => line.text);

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
    return texts(real);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

void test("a rotation before the active file is opened is read whole", () => {
  assert.deepEqual(during("openSync"), ["1", "2", "3"]);
});

for (const call of ["readdirSync", "lstatSync"] as const)
  void test(`a rotation before ${call} defers`, () => {
    assert.throws(() => during(call), { message: "ledger rotated while reading" });
  });

void test("a rotation after the snapshot reads the segments as they were", () => {
  assert.deepEqual(during("readSync"), ["1", "2"]);
});

function created(at: "listing" | "end", stable: boolean): [string[], boolean] {
  const folder = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "segments-")));
  const real = join(folder, "ledger.jsonl");
  const write = (): void => fs.writeFileSync(real, "1\n");
  const list = fs.readdirSync as (...args: unknown[]) => unknown;
  if (at === "listing") {
    mock.method(fs, "readdirSync", (...args: unknown[]) => {
      if (!fs.existsSync(real)) write();
      return list(...args);
    });
    syncBuiltinESMExports();
  }
  try {
    const request = { stable, ...(at === "end" ? { afterRead: write } : {}) };
    const lines = [...ledgerLines(real, request)].map((line) => line.text);
    return [lines, fs.existsSync(real)];
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

const firstWrites = [
  ["listing", false],
  ["listing", true],
  ["end", true],
] as const;
for (const [at, stable] of firstWrites)
  void test(`a first write at the ${at} is no rotation (stable=${String(stable)})`, () => {
    assert.deepEqual(created(at, stable), [["1"], true]);
  });

void test("an active file that never opens yet keeps its name defers after one reopen", () => {
  let opened = 0;
  const open = fs.openSync as (...args: unknown[]) => unknown;
  mock.method(fs, "openSync", (...args: unknown[]) => {
    if (!String(args[0]).endsWith("ledger.jsonl")) return open(...args);
    opened++;
    throw Object.assign(new Error("ENOENT: injected"), { code: "ENOENT" });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => read("1\n"), { message: "ledger rotated while reading" });
    assert.equal(opened, 2);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
});

void test("an active file appearing beside history defers", () => {
  const folder = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "segments-")));
  const real = join(folder, "ledger.jsonl");
  fs.writeFileSync(`${real}.archive-0000000000000001`, "1\n");
  const list = fs.readdirSync as (...args: unknown[]) => unknown;
  mock.method(fs, "readdirSync", (...args: unknown[]) => {
    fs.writeFileSync(real, "2\n");
    return list(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => [...ledgerLines(real)], { message: "ledger rotated while reading" });
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

/** Streams a ledger whose active file holds `content`. */
function read(content: string | Buffer): string[] {
  const folder = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "segments-")));
  const real = join(folder, "ledger.jsonl");
  fs.writeFileSync(real, content);
  try {
    return texts(real);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

const MIB = 1024 * 1024;

void test("rows that straddle read chunks, and an unterminated last row, are read whole", () => {
  const rows = ["a", "b", "c", "d", "e"].map((letter) => `${letter}é`.repeat(MIB / 3));
  assert.deepEqual(read(rows.join("\n")), rows);
  assert.deepEqual(read("\n\nx\n\n"), ["", "", "x", ""]);
});

void test("a row longer than the buffer is read whole, terminated or not", () => {
  const long = "é".repeat(MIB + 1);
  assert.deepEqual(read(`x\n${long}\ny\n${long}`), ["x", long, "y", long]);
});

void test("CRLF is one line break even across read chunks", () => {
  const wide = "x".repeat(256 * 1024 - 2);
  assert.deepEqual(read(`\n${wide}\r\n\r\ny\nz\r\nlast`), ["", wide, "", "y", "z", "last"]);
});

void test("journal streams preserve a BOM and split CRLF across chunks", () => {
  const chunks = ["\ufeff{}\r", "\n\r", "\n{}\n", "last"].map((text) => Buffer.from(text));
  let unterminated = 0;
  const rows = streamLedgerLines(chunks, undefined, () => unterminated++);
  assert.deepEqual([...rows], ["\ufeff{}", "", "{}", "last"]);
  assert.equal(unterminated, 1);
  assert.throws(() => [...streamLedgerLines([Buffer.from("{}\r")])], {
    message: "ledger has carriage returns",
  });
});

void test("a bare carriage return or bad UTF-8 in a later chunk fails the read", () => {
  const head = "x\n".repeat(MIB);
  assert.throws(() => read(`${head}y\rz\n`), { message: "ledger has carriage returns" });
  assert.throws(() => read(Buffer.concat([Buffer.from(head), Buffer.from([0xc3, 0x0a])])), {
    message: "the ledger is not UTF-8",
  });
});

void test("a filtered read yields what may match, and counts every line", () => {
  const skipped = '{"event":"usage","ref":"a"}';
  const rows = [
    skipped,
    '{"event":"select","ref":"b"}',
    '{"event":"select","ref":"a"}',
    '{"event":"usage","ref":"\\u0061"}',
    "[".repeat(200),
    "[".repeat(199),
    skipped,
    '{"ref":"a","event":"complete"}',
  ];
  const folder = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "segments-")));
  const real = join(folder, "ledger.jsonl");
  fs.writeFileSync(`${real}.archive-0000000000000001`, rows.slice(0, 4).join("\n") + "\n");
  fs.writeFileSync(real, rows.slice(4).join("\n") + "\n");
  try {
    const got = [...ledgerLines(real, { events: ["select", "complete"], refs: ["a"] })];
    assert.deepEqual(
      got.map(({ pos, number, text }) => [pos, number, text]),
      [2, 3, 4, 7].map((pos) => [pos, (pos % 4) + 1, rows[pos]]),
    );
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

void test("a stable read fails when the ledger rotates before it ends, through the caller's error", () => {
  const folder = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "segments-")));
  const real = join(folder, "ledger.jsonl");
  fs.writeFileSync(real, "1\n");
  const afterRead = (): void => {
    fs.renameSync(real, `${real}.archive-0000000000000001`);
  };
  const fail = (kind: string, reason: string): never => {
    throw new Error(`${kind}: ${reason}`);
  };
  try {
    assert.throws(() => [...ledgerLines(real, { stable: true, afterRead, fail })], {
      message: "defer: ledger rotated while reading",
    });
    fs.mkdirSync(real);
    assert.throws(() => [...ledgerLines(real, { fail })], {
      message: "access: ledger segment is not a plain file",
    });
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
