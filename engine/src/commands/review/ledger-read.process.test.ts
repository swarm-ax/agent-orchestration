// The review ledger reader against `JsonlStore.iter_entries` and `_review_rows` on real files: the
// segment order and positions, the layouts only Python reads, unreadable files, and the prefilter
// (a line is skipped unparsed only when it holds no asked event, no escape and few brackets).
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import {
  BAD_UTF8,
  BASE,
  DEFER,
  ledger,
  local,
  python,
  temp,
} from "./ledger-harness.process.test.ts";
import type { Layout, Op } from "./ledger-harness.process.test.ts";
import { ledgerEntries } from "./ledger-read.ts";
import { Defer } from "./report-text.ts";

const SHA = "a".repeat(40);
const line = (run: string, extra: object = {}) =>
  JSON.stringify({ event: "review-round", repo: "o/r", ref: "PR-7", run_id: run, ...extra });
const entries = (path: string, validate = false): Op => ({
  ...BASE,
  mode: "entries",
  path,
  validate,
});
const rounds = (path: string, extra: Partial<Op> = {}): Op => ({ ...BASE, path, ...extra });
/** The rows or entries the port answers. */
const answer = <T>(op: Op) => (JSON.parse(local(op)) as [string, T[]])[1];

/** Each op answers as Python does. */
function same(ops: readonly Op[]): void {
  const want = python(ops);
  ops.forEach((op, index) => assert.equal(local(op), want[index], JSON.stringify(op)));
}
const defers = (layout: Layout, extra: Partial<Op> = {}) =>
  assert.equal(local(rounds(ledger(layout), extra)), DEFER, JSON.stringify(layout));

void test("archives in order, then the active file; positions count every line", () => {
  const layout = {
    archives: [[line("r1"), "", "{", "[]"], [line("r2", { result: "clean" })]],
    active: ["  ", line("r1", { result: "findings" }), line("r3")],
  };
  const path = ledger(layout);
  same([entries(path), rounds(path), rounds(path, { candidate: null, event: "self-review" })]);
  assert.deepEqual(
    answer<[number]>(entries(path)).map(([pos]) => pos),
    [0, 4, 6, 7],
  );
});

void test("a missing ledger, folder or active file reads as Python does", () => {
  const missing = join(temp, "missing-folder", "ledger.jsonl");
  const archivesOnly = ledger({ archives: [[line("r1")]] });
  same([rounds(ledger({})), rounds(missing), rounds(archivesOnly), entries(archivesOnly)]);
  same([rounds(ledger({ active: [line("r1")], tail: line("r2") }))]);
  same([rounds(ledger({ active: [], tail: "" }))]);
});

void test("layouts only Python reads defer: rollups, ordered and split streams", () => {
  for (const beside of [
    ".rollup",
    ".rollup-0000000000000001",
    ".rollup.pending",
    ".order",
    ".usage.jsonl",
  ])
    defers({ active: [line("r1")], beside: [beside] });
  const path = ledger({
    active: [line("r1")],
    beside: [".archive-12", ".archive-x", ".archives.selection-cache.json"],
  });
  same([rounds(path)]);
});

const root = process.getuid?.() === 0;
const ACCESS = JSON.stringify(["access"]);
/** The path answers as Python does, with a ledger access error, strict and not. */
const unreachable = (path: string) => {
  const ops = [rounds(path), rounds(path, { strict: false }), entries(path)];
  same(ops);
  for (const op of ops) assert.equal(local(op), ACCESS, JSON.stringify(op));
};

void test("a link or special file defers; a directory or an unreadable file is an access error", () => {
  const target = ledger({ active: [line("r1")] });
  const linked = join(dirname(ledger({})), "ledger.jsonl");
  symlinkSync(target, linked);
  assert.equal(local(rounds(linked)), DEFER);
  const folder = join(dirname(ledger({})), "ledger.jsonl");
  mkdirSync(folder);
  same([rounds(folder)]);
  assert.equal(local(rounds(folder)), ACCESS);
  const archived = ledger({ active: [line("r1")] });
  mkdirSync(`${archived}.archive-0000000000000001`);
  same([rounds(archived), entries(archived)]);
  assert.equal(local(rounds(archived)), ACCESS);
  if (root) return; // root reads a file whatever its mode
  const locked = ledger({ archives: [[line("r1")]], active: [line("r2")] });
  chmodSync(locked, 0o000);
  same([rounds(locked)]);
  assert.equal(local(rounds(locked)), ACCESS);
  chmodSync(`${locked}.archive-0000000000000001`, 0o000);
  same([rounds(locked)]);
});

void test("a path the store cannot stat is an access error, strict or not, as in Python", () => {
  const base = dirname(ledger({}));
  writeFileSync(join(base, "file"), "x");
  unreachable(join(base, "file", "ledger.jsonl")); // ENOTDIR
  symlinkSync("loop-b", join(base, "loop-a"));
  symlinkSync("loop-a", join(base, "loop-b"));
  unreachable(join(base, "loop-a", "ledger.jsonl")); // ELOOP
  unreachable(join(base, "n".repeat(300))); // ENAMETOOLONG
  const named = join(base, "r".repeat(250));
  writeFileSync(named, `${line("r1")}\n`);
  unreachable(named); // ENAMETOOLONG on Python's rollup index probe
  if (root) return;
  const shut = ledger({ archives: [[line("r1")]], active: [line("r2")] });
  chmodSync(dirname(shut), 0o600);
  unreachable(shut); // EACCES on the segment
  const parent = join(base, "parent");
  mkdirSync(join(parent, "inner"), { recursive: true });
  writeFileSync(join(parent, "inner", "ledger.jsonl"), `${line("r1")}\n`);
  chmodSync(parent, 0o000);
  unreachable(join(parent, "inner", "ledger.jsonl")); // EACCES resolving the folder
  chmodSync(parent, 0o700);
  chmodSync(dirname(shut), 0o700);
  const unlisted = ledger({ archives: [[line("r1")]], active: [line("r2")] });
  chmodSync(dirname(unlisted), 0o300);
  assert.equal(local(rounds(unlisted)), DEFER); // Python reads the active file only
  chmodSync(dirname(unlisted), 0o700);
});

void test("invalid UTF-8 is a ledger access error; under validation, or when not strict, it defers", () => {
  const path = ledger({ archives: [[line("r1")]], active: [BAD_UTF8, line("r2")] });
  same([rounds(path)]);
  assert.equal(local(rounds(path)), JSON.stringify(["access"]));
  assert.equal(local(rounds(path, { validate: true })), DEFER);
  assert.throws(() => ledgerEntries(path, { events: ["review-round"], strict: false }), Defer);
});

void test("mixed LF and CRLF count blank physical lines across segments as Python does", () => {
  const path = ledger({
    archives: [[`${line("r1")}\r`, "\r"]],
    active: [line("r2"), "\r", `${line("r3")}\r`],
  });
  same([entries(path, true), rounds(path)]);
  assert.deepEqual(
    answer<[number]>(entries(path, true)).map(([pos]) => pos),
    [0, 2, 4],
  );
});

void test("a UTF-8 BOM remains a malformed first line in native validation", () => {
  const ops = ["\ufeff\n", `\ufeff${line("bom")}\n`, `\ufeff${line("bom")}\r\n`].map((tail) =>
    entries(ledger({ active: [], tail }), true),
  );
  same(ops);
  for (const op of ops)
    assert.deepEqual(JSON.parse(local(op)), [
      "invalid",
      "repair malformed review ledger row in ledger.jsonl line 1 and rerun land-check",
    ]);
});

void test("a bare carriage return defers to Python's line splitting", () => {
  const path = ledger({ active: [], tail: `${line("r1")}\r${line("r2")}\r` });
  const op = entries(path, true);
  assert.deepEqual(
    (JSON.parse(python([op])[0] ?? "") as [string, [number][]])[1].map(([pos]) => pos),
    [0, 1],
  );
  assert.equal(local(op), DEFER);
  defers({ active: [`{"event":"select","note":"a\rb"}`] });
});

const CHUNK = 1 << 20;
/** A kept row whose note puts `char` at byte `at` of the file, after the text `before`. */
function straddling(before: string, run: string, char: string, at: number): string {
  const open = line(run, { note: "" }).slice(0, -2);
  const pad = at - Buffer.byteLength(before) - Buffer.byteLength(open);
  return `${open}${"x".repeat(pad)}${char}y"}`;
}

void test("lines across read chunks, with characters split between them, read whole", () => {
  const rows = [line("r0")];
  const at = (text: string) => `${rows.join("\n")}\n${text}`;
  rows.push(straddling(at(""), "r1", "😀", CHUNK - 2));
  rows.push(straddling(at(""), "r2", "€", 2 * CHUNK - 1));
  rows.push(straddling(at(""), "r3", "é", 3 * CHUNK - 6), line("r4"));
  assert.equal(Buffer.byteLength(at("")), 3 * CHUNK + Buffer.byteLength(line("r4")) + 1);
  const path = ledger({ active: rows });
  same([rounds(path), entries(path)]);
  assert.equal(answer(rounds(path)).length, 5);
});

void test("prefilter: an escaped event, a BOM, brackets and malformed lines answer as Python does", () => {
  const escapedKey = String.raw`{"\u0065vent":"review-round","repo":"o/r","ref":"PR-7","run_id":"e1"}`;
  const escapedValue = String.raw`{"event":"review\u002dround","repo":"o/r","ref":"PR-7","run_id":"e2"}`;
  const escapedRepo = String.raw`{"event":"review-round","repo":"o\/r","ref":"PR\u002d7","run_id":"e3"}`;
  const bom = `\ufeff${line("bom")}`;
  const wide = `{"event":"select","x":[${"[],".repeat(250)}[]]}`;
  const wideKept = `{"event":"review-round","repo":"o/r","ref":"PR-7","run_id":"w1","x":[${"[],".repeat(250)}[]]}`;
  const needleOnly = `{"event":"select","note":"review-round","n":1.5,"m":-0,"e":1e400}`;
  const malformed = [
    "",
    "   ",
    "{",
    "[]",
    "5",
    '"review-round"',
    "nul",
    '{"event":"review-round"',
    "{}",
  ];
  const path = ledger({
    active: [escapedKey, escapedValue, escapedRepo, bom, wide, wideKept, needleOnly, ...malformed],
  });
  same([rounds(path), entries(path)]);
  const rows = answer<{ run_id: string }>(rounds(path)).map((row) => row.run_id);
  assert.deepEqual(rows, ["e1", "e2", "e3", "w1"]);
  const started = ledger({ archives: [[bom, line("a1")]], active: [bom, "{}"] });
  same([rounds(started), entries(started), entries(started, true)]);
});

void test("a line that names an asked event yet is no such row answers as Python does", () => {
  // JSON.parse reads it as json.loads does, so the Python-shaped decoder, which would defer, is not asked.
  const needle = (extra: string) => `{"event":"select","note":{"event":"review-round"},${extra}}`;
  const read = ledger({
    active: [
      needle(`"big":123456789012345678901`),
      needle(`"long":${"9".repeat(640)}`),
      needle(`"x":${"[".repeat(198)}${"]".repeat(198)}`),
      line("r1"),
    ],
  });
  same([rounds(read), entries(read), entries(read, true)]);
  assert.deepEqual(
    answer<{ run_id: string }>(rounds(read)).map((row) => row.run_id),
    ["r1"],
  );
  // Past 640 digits Python's answer depends on PYTHONINTMAXSTRDIGITS; nesting decides RecursionError.
  defers({ active: [needle(`"long":${"9".repeat(641)}`)] });
  defers({ active: [needle(`"x":${"[".repeat(210)}${"]".repeat(210)}`)] });
  const skipped = ledger({
    active: [`{"event":"select","big":123456789012345678901}`, line("r1")],
  });
  same([rounds(skipped)]);
});

void test("validation rejects the first malformed line with Python's message; blank lines pass", () => {
  const archived = ledger({ archives: [[line("r1"), "  ", "{"]], active: ["5"] });
  const active = ledger({ archives: [[line("r1"), ""]], active: [line("r2"), "[]", "{"] });
  const blank = ledger({ active: ["", "   ", line("r1", { base: SHA, head: SHA, dirty: false })] });
  const ops = [archived, active, blank].flatMap((path) => [
    entries(path, true),
    rounds(path, { validate: true }),
  ]);
  same(ops);
  assert.ok(
    local(ops[0] as Op).includes("in ledger.jsonl.archive-0000000000000001 line 3 and rerun"),
  );
});

void test("a kept row that repeats a key, or holds NaN, a float or a big integer, defers", () => {
  defers({
    active: [`{"event":"review-round","repo":"o/r","repo":"o/r","ref":"PR-7","run_id":"d1"}`],
  });
  defers({ active: [line("n1").replace("}", ',"cap_decision":NaN}')] });
  defers({ active: [line("f1").replace("}", ',"lineage_depth":1.0}')] });
  defers({ active: [line("b1").replace("}", ',"charge_v1":123456789012345678901}')] });
  defers({ active: [`{"event":"select","x":${"[".repeat(250)}${"]".repeat(250)}}`] });
  defers({ active: [`{"event":"select","x":${"[".repeat(1200)}${"]".repeat(1200)}}`] });
  // A kept row JSON.parse refuses (NaN) is still checked for a repeated key.
  const slow = `{"event":"review-round","repo":"o/r","repo":"o/r","ref":"PR-7","run_id":"d2","x":NaN}`;
  assert.equal(local(entries(ledger({ active: [slow] }))), DEFER);
  const ignored = ledger({ active: [`{"event":"select","a":1,"a":2}`, line("r1")] });
  same([rounds(ignored)]);
});

/** A kept row that nests `count` containers, its root object included. */
const nested = (count: number) =>
  line("n1", { x: "<x>" }).replace('"<x>"', `${"[".repeat(count - 1)}${"]".repeat(count - 1)}`);

void test("a kept row nesting up to 200 containers reads as Python's; 201 defers", () => {
  const path = ledger({ active: [nested(199), nested(200), line("r2")] });
  same([rounds(path), entries(path), entries(path, true)]);
  assert.equal(answer(entries(path)).length, 3);
  defers({ active: [nested(201), line("r2")] });
});

void test("a rotation while reading defers; a quiet read answers as Python does", () => {
  const read = (path: string, afterRead: () => void) =>
    ledgerEntries(path, { events: ["review-round"], strict: true, afterRead });
  const rotated = ledger({ archives: [[line("r1")]], active: [line("r2")] });
  same([rounds(rotated)]);
  const rotate = () => {
    renameSync(rotated, `${rotated}.archive-0000000000000002`);
    writeFileSync(rotated, `${line("r3")}\n`);
  };
  assert.throws(() => read(rotated, rotate), Defer);
  const archived = ledger({ active: [line("r1")] });
  const archive = () => writeFileSync(`${archived}.archive-0000000000000001`, "");
  assert.throws(() => read(archived, archive), Defer);
  const replaced = ledger({ active: [line("r1")] });
  const replace = () => {
    writeFileSync(`${replaced}.next`, `${line("r2")}\n`);
    renameSync(`${replaced}.next`, replaced);
  };
  assert.throws(() => read(replaced, replace), Defer);
  const created = ledger({ archives: [[line("r1")]] });
  assert.throws(() => read(created, () => writeFileSync(created, "")), Defer);
  const quiet = ledger({ archives: [[line("r1")]], active: [line("r2")] });
  assert.equal(read(quiet, () => undefined).length, 2);
});
