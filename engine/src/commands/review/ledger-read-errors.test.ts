// Every file system call of the review ledger reader, failing with each errno or with a value that is
// no OSError. An errno where Python's store stat raises (`_segment_stamp`, the rollup index probe)
// is a ledger access error whatever `strict` is; one inside the read is an access error when strict
// and defers otherwise; one Python never sees (a link swapped in, a folder it cannot list, a change
// while reading) defers. Anything that is not an OSError propagates as it was thrown. The process
// tests compare the errnos a real file system can produce with Python.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, mock, test } from "node:test";

import { LedgerAccessError, ledgerEntries } from "./ledger-read.ts";
import { Defer } from "./report-text.ts";

const folder = fs.realpathSync(fs.mkdtempSync(join(resolve(tmpdir()), "ao-ledger-errors-")));
after(() => fs.rmSync(folder, { recursive: true, force: true }));
const path = join(folder, "ledger.jsonl");
const archive = `${path}.archive-0000000000000001`;
const row = (run: string) => `${JSON.stringify({ event: "review-round", run_id: run })}\n`;
fs.writeFileSync(archive, row("r1"));
fs.writeFileSync(path, row("r2"));

type Call = "realpathSync" | "lstatSync" | "readdirSync" | "openSync" | "fstatSync" | "readSync";
/** Where a call fails: the call, which of its calls (from 1), and the path it must name. */
type Target = { readonly call: Call | "closeSync"; readonly nth: number; readonly on?: string };
const CODES = {
  EACCES: 13,
  ENOENT: 2,
  ENOTDIR: 20,
  ELOOP: 40,
  EISDIR: 21,
  ENAMETOOLONG: 36,
  EMFILE: 24,
  EIO: 5,
};
type Code = keyof typeof CODES;
const oserror = (code: Code) =>
  Object.assign(new Error(`${code}: injected`), { code, errno: -CODES[code], syscall: "injected" });

/** Reads the ledger with the target's call throwing `thrown`; the answer, or what escaped. */
function read(target: Target, thrown: unknown, strict: boolean): string {
  const original = fs[target.call] as (...args: unknown[]) => unknown;
  let seen = 0;
  mock.method(fs, target.call, (...args: unknown[]) => {
    if (target.on === undefined || args[0] === target.on) seen++;
    if (seen === target.nth && (target.on === undefined || args[0] === target.on)) {
      seen++;
      throw thrown;
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    return `rows:${ledgerEntries(path, { events: ["review-round"], strict }).length}`;
  } catch (error) {
    if (error instanceof LedgerAccessError) return "access";
    if (error instanceof Defer) return error === thrown ? "thrown" : "defer";
    if (error === thrown) return "thrown";
    throw error;
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
}

const strictly = (strict: boolean) => (strict ? "access" : "defer");
/** Each target and what an errno there gives: by code, else `other`. */
const CASES: readonly [string, Target, (code: Code, strict: boolean) => string][] = [
  [
    "realpath of the folder",
    { call: "realpathSync", nth: 1 },
    (code) => (code === "ENOENT" ? "rows:0" : "access"),
  ],
  // An active file that is gone yet there after the read was created meanwhile: the read defers.
  [
    "lstat of the active file",
    { call: "lstatSync", nth: 1, on: path },
    (code) => (code === "ENOENT" ? "defer" : "access"),
  ],
  [
    "lstat of the rollup index",
    { call: "lstatSync", nth: 1, on: `${path}.rollup` },
    (code) => (code === "ENOENT" ? "rows:2" : "access"),
  ],
  [
    "lstat of an archive",
    { call: "lstatSync", nth: 1, on: archive },
    (code, strict) => (code === "ENOENT" ? strictly(strict) : "access"),
  ],
  ["lstat after the read", { call: "lstatSync", nth: 2, on: path }, () => "defer"],
  ["listing the folder", { call: "readdirSync", nth: 1 }, () => "defer"],
  ["listing the folder again", { call: "readdirSync", nth: 2 }, () => "defer"],
  [
    "open of the active file",
    { call: "openSync", nth: 1, on: path },
    (code, strict) => (code === "ENOENT" || code === "ELOOP" ? "defer" : strictly(strict)),
  ],
  [
    "open of an archive",
    { call: "openSync", nth: 1, on: archive },
    (code, strict) => (code === "ELOOP" ? "defer" : strictly(strict)),
  ],
  ["fstat of the active file", { call: "fstatSync", nth: 1 }, (_code, strict) => strictly(strict)],
  ["fstat of an archive", { call: "fstatSync", nth: 2 }, (_code, strict) => strictly(strict)],
  ["read of an archive", { call: "readSync", nth: 1 }, (_code, strict) => strictly(strict)],
  ["read of the active file", { call: "readSync", nth: 3 }, (_code, strict) => strictly(strict)],
  ["close of an archive", { call: "closeSync", nth: 1 }, (_code, strict) => strictly(strict)],
  ["close of the active file", { call: "closeSync", nth: 2 }, (_code, strict) => strictly(strict)],
];

void test("the reader answers as it would with no fault injected", () => {
  assert.equal(read({ call: "lstatSync", nth: 0 }, undefined, true), "rows:2");
});

void test("each errno of each call is an access error, a deferral or no fault, as Python's store has it", () => {
  for (const [name, target, want] of CASES)
    for (const code of Object.keys(CODES) as Code[])
      for (const strict of [true, false])
        assert.equal(
          read(target, oserror(code), strict),
          want(code, strict),
          `${name} ${code} ${strict}`,
        );
});

void test("a value that is no OSError propagates from each call as it was thrown", () => {
  const values = () => [new Defer("injected"), "boom", new Error("no errno"), new TypeError("bug")];
  for (const [name, target] of CASES)
    for (const thrown of values())
      for (const strict of [true, false])
        assert.equal(read(target, thrown, strict), "thrown", `${name} ${String(thrown)} ${strict}`);
});

void test("only an encoding error of the decoder is the ledger's UTF-8 error", () => {
  const decode = (thrown: unknown, strict: boolean, validate = false) => {
    mock.method(TextDecoder.prototype, "decode", () => {
      throw thrown;
    });
    try {
      return ledgerEntries(path, { events: ["review-round"], strict, validate });
    } finally {
      mock.restoreAll();
    }
  };
  const encoding = Object.assign(new TypeError("bad"), {
    code: "ERR_ENCODING_INVALID_ENCODED_DATA",
  });
  assert.throws(() => decode(encoding, true), LedgerAccessError);
  assert.throws(() => decode(encoding, false), Defer);
  assert.throws(() => decode(encoding, true, true), Defer);
  for (const thrown of [new Defer("injected"), "boom", new TypeError("bug")])
    assert.throws(
      () => decode(thrown, true),
      (error: unknown) => error === thrown,
    );
});
