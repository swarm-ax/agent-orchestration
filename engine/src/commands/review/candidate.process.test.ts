// Differential test for binding a staged candidate tree against the real bind_staged and _manifest:
// git answers from a script on both sides (Python through _git and the subprocess module, TypeScript
// through runGit with a fake exec), over a corpus of unusual separators, sizes and paths. Then the
// same check on a real repository, and checks, by counted work, that the digest stays linear.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import { spawnExec } from "../../core/entry.ts";
import type { Exec } from "../../core/entry.ts";
import { bindStaged, reviewGit } from "./entry.ts";
import type { Row } from "./entry.ts";
import {
  A,
  B,
  C,
  assertLinear,
  compare,
  json,
  mostly,
  python,
  sample,
  sha,
} from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

const body = String.raw`
import io, subprocess
cand = mod("orch_review_candidate")
G = type(core).__getattr__.__globals__
SCRIPT = {}

def answer(argv, stdin=b""):
    verb = next(arg for arg in argv if not arg.startswith("-"))
    calls.append([" ".join(argv), stdin.decode("latin1")])
    got = SCRIPT.get(verb, {})
    return got.get("code", 0), got.get("out", "").encode("latin1")

def fake_git(root, *argv, timeout=None):
    code, out = answer(list(argv))
    text = out.decode("utf-8", "replace").replace("\r\n", "\n").replace("\r", "\n")
    return code, text

def checked(args):
    if any(isinstance(arg, str) and "\0" in arg for arg in args):
        raise ValueError("embedded null byte")
    return args[1:]

class Popen:
    def __init__(self, args, cwd=None, stdin=None, stdout=None, stderr=None):
        self.code, out = answer(checked(args), stdin.read())
        self.stdout = io.BufferedReader(io.BytesIO(out))
    def __enter__(self):
        return self
    def __exit__(self, *exc):
        self.stdout.close()
    def wait(self):
        return self.code

def run(args, cwd=None, capture_output=False, check=False):
    code, out = answer(checked(args))
    if check and code:
        raise subprocess.CalledProcessError(code, args)
    return subprocess.CompletedProcess(args, code, out, b"")

cand.subprocess = types.SimpleNamespace(run=run, Popen=Popen, PIPE=subprocess.PIPE,
                                        DEVNULL=subprocess.DEVNULL, CalledProcessError=subprocess.CalledProcessError)
G["_git"] = fake_git

class Record(dict):
    added = None
    def update(self, *args, **kwargs):
        self.added = dict(*args, **kwargs)
        super().update(*args, **kwargs)

def bind(record, previous, script):
    SCRIPT.clear()
    SCRIPT.update(script)
    del calls[:]
    record = Record(record)
    try:
        cand.bind_staged(core, "/repo", record, previous)
        return [record.added or {}, list(calls)]
    except ValueError as exc:
        return [str(exc), list(calls)]

OPS = {"bind": bind}
`;

interface Answer {
  readonly code?: number;
  readonly out?: string;
}
type Script = Readonly<Record<string, Answer>>;

/** bindStaged over runGit, with git answering from `script` and each call recorded. */
function bind(record: Row, previous: Row, script: Script): unknown {
  const calls: string[][] = [];
  const exec: Exec = (request) => {
    const verb = request.args.find((arg) => !arg.startsWith("-")) ?? "";
    calls.push([request.args.join(" "), Buffer.from(request.input).toString("latin1")]);
    const { code = 0, out = "" } = script[verb] ?? {};
    return {
      kind: "exit",
      status: code,
      stdout: Buffer.from(out, "latin1"),
      stderr: new Uint8Array(),
    };
  };
  return [bindStaged(reviewGit(exec, { cwd: "/repo", env: {} }), record, previous), calls];
}

const T = sha("e");
const space = fc.constantFrom(" ", " ", " ", "\t", "  ", "\x0b", "\x0c", "\r", "\n", " \t ");
const pathArb = fc.constantFrom(
  "f",
  "a b",
  "a\nb",
  "t\tab",
  "\xff\xfe",
  "dir/\xc3\xa9",
  "",
  "\r",
  "x".repeat(300),
);
const modeArb = mostly("100644", "100755", "120000", "000000", "160000", "040000");
const oidArb = mostly(
  sha("1"),
  sha("2"),
  "3".repeat(64),
  sha("1").toUpperCase(),
  "0".repeat(40),
  "zz",
);
const contentArb = fc.oneof(
  fc.constantFrom("", "\n", "\0", "data", "a\nb\0c\xff"),
  fc.uint8Array({ maxLength: 40 }).map((bytes) => Buffer.from(bytes).toString("latin1")),
);
const entryArb = fc.record({
  path: pathArb,
  mode: modeArb,
  oid: oidArb,
  content: contentArb,
  sep: space,
});
// How the batch answers one blob: mostly well formed, sometimes with another oid, kind, size or end.
const objectArb = fc.record({
  oid: mostly("same", "other", "upper"),
  kind: mostly("blob", "tree", "commit"),
  size: mostly("exact", "+", "0", "_", "-0", "more", "less", "x", "-1", "huge"),
  end: mostly("\n", "", "X", "\r\n"),
  sep: space,
});

function sizeText(size: string, length: number): string {
  if (size === "+") return `+${length}`;
  if (size === "0") return `0${length}`;
  if (size === "_")
    return length > 9 ? `${String(length)[0]}_${String(length).slice(1)}` : `${length}`;
  if (size === "-0") return length === 0 ? "-0" : `-${length}`;
  if (size === "more") return `${length + 1}`;
  if (size === "less") return `${Math.max(length - 1, 0)}`;
  if (size === "x") return `x${length}`;
  if (size === "-1") return "-1";
  return size === "huge" ? "99999999999999999999" : `${length}`;
}

const diffArb = fc
  .tuple(
    fc.array(fc.tuple(entryArb, objectArb), { maxLength: 4 }),
    mostly("none", "double-nul", "no-nul", "extra-token", "few-tokens", "lone-nul", "trailing"),
    mostly(0, 1, 128),
    mostly(0, 0, 1),
  )
  .map(([pairs, shape, diffCode, batchCode]): Script => {
    const header = ({ mode, oid, sep }: { mode: string; oid: string; sep: string }) =>
      [":100644", mode, A, oid, "M"].join(sep);
    let raw = pairs.map(([entry]) => `${header(entry)}\0${entry.path}\0`).join("");
    if (shape === "double-nul") raw += "\0";
    if (shape === "no-nul") raw = raw.slice(0, -1);
    if (shape === "extra-token") raw = raw.replace(" M\0", " M R\0");
    if (shape === "few-tokens") raw = raw.replace(` ${A}`, "");
    if (shape === "lone-nul") raw = "\0";
    const readable = pairs.filter(([entry]) => entry.mode !== "000000" && entry.mode !== "160000");
    let batch = readable
      .map(([entry, answer]) => {
        const oid = { same: entry.oid, other: sha("9"), upper: entry.oid.toUpperCase() }[
          answer.oid
        ];
        const size = sizeText(answer.size, Buffer.byteLength(entry.content, "latin1"));
        return `${[oid, answer.kind, size].join(answer.sep)}\n${entry.content}${answer.end}`;
      })
      .join("");
    if (shape === "trailing") batch += "x";
    return {
      "rev-parse": { out: `${C}\n` },
      "write-tree": { out: `${T}\n` },
      "diff-tree": { code: diffCode, out: raw },
      "cat-file": { code: batchCode, out: batch },
    };
  });

const bound = { candidate_parent: C, candidate_sha256: "f".repeat(64) };
const previousArb = mostly<Row>(
  {},
  bound,
  { ...bound, candidate_parent: C.toUpperCase() },
  { ...bound, candidate_parent: "c".repeat(64) },
  { ...bound, candidate_sha256: "f".repeat(63) },
  { ...bound, candidate_sha256: "\u00e9".repeat(64) },
  { ...bound, candidate_sha256: "\u{1F600}".repeat(64) },
  { ...bound, candidate_sha256: 7 },
  { candidate_parent: C },
  { result: "clean" },
);
// An undefined base or head drops the key, which Python reads as KeyError.
const recordArb = fc.record({
  base: mostly<unknown>(A, "", "HEAD", "a\0b", null, 7, "-x", "\u00e9", undefined),
  head: mostly<unknown>(T, T.toUpperCase(), "", null, 7, [T], undefined),
  dirty: fc.constant(true),
});
const headArb = fc.record({
  "rev-parse": mostly<Answer>(
    { out: `${C}\n` },
    { code: 128 },
    { out: C },
    { out: ` ${C}\r\n` },
    { out: `${C.toUpperCase()}\n` },
    { out: "bogus\n" },
  ),
  "write-tree": mostly<Answer>(
    { out: `${T}\n` },
    { code: 1, out: `${T}\n` },
    { out: T },
    { out: `${T}\r\n` },
    { out: `${T}\r` },
    { out: `${B}\n` },
    { out: `${T.toUpperCase()}\n` },
  ),
});
const opArb = fc
  .tuple(recordArb, previousArb, diffArb, headArb)
  .map(([record, previous, script, head]): Op => [
    "bind",
    record,
    previous,
    { ...script, ...head },
  ]);

/** One blob whose batch header is `header`: the size and token cases the corpus reaches rarely. */
function boundaries(): Op[] {
  const blob = (header: string): Op => [
    "bind",
    { base: A, head: T, dirty: true },
    {},
    {
      "rev-parse": { out: `${C}\n` },
      "write-tree": { out: `${T}\n` },
      "diff-tree": { out: `:100644 100644 ${A} ${sha("1")} M\0f\0` },
      "cat-file": { out: `${sha("1")} ${header}\n0123456789ab\n` },
    },
  ];
  const headers = ["blob 12", "blob 1_2", "blob +1_2", "blob 1__2", "blob -1", "blob 12 x", "blob"];
  // A negative size reads to the end in Python, so a second blob after it must not be read.
  const [first, second] = [sha("1"), sha("2")].map((oid) => `:100644 100644 ${A} ${oid} M\0f\0`);
  const negative: Op = [
    "bind",
    { base: A, head: T, dirty: true },
    {},
    {
      "rev-parse": { out: `${C}\n` },
      "write-tree": { out: `${T}\n` },
      "diff-tree": { out: `${first}${second}` },
      "cat-file": { out: `${sha("1")} blob -1\n${sha("2")} blob 3\nabc\n` },
    },
  ];
  return [...headers.map(blob), negative];
}

void test("binding a staged candidate matches Python on scripted git answers", () => {
  const ops = json([...boundaries(), ...sample(opArb, 3000, 617)]);
  compare(ops, { bind } as Record<string, (...args: unknown[]) => unknown>, body, [
    "record a committed review with a new --run-id and --head COMMIT_SHA",
    "stage the reviewed tree and rerun review-round with its git write-tree SHA",
    "restore the reviewed tree and blobs and rerun review-round",
    "candidate_sha256",
    "cat-file --batch",
  ]);
});

const realBody = String.raw`
cand = mod("orch_review_candidate")

def real(root, record):
    try:
        cand.bind_staged(core, root, record, {})
        return {key: record[key] for key in ("candidate_parent", "candidate_sha256")}
    except ValueError as exc:
        return str(exc)

OPS = {"real": real}
`;

void test("a real staged tree binds to the same parent and digest as Python", () => {
  const root = mkdtempSync(join(resolve(tmpdir()), "ao-candidate-"));
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
      cwd: root,
      env,
      encoding: "utf8",
    }).trim();
  try {
    git("init", "-q");
    for (const name of ["kept", "gone", "mode", "a b"])
      writeFileSync(join(root, name), `${name}\n`);
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(root, "kept"), "changed\0\n");
    writeFileSync(join(root, "new\nline"), Buffer.from([0xff, 0x00, 0x0a]));
    writeFileSync(join(root, "large"), "x".repeat(200_000));
    writeFileSync(Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0xff, 0x41])]), "latin\n");
    symlinkSync("kept", join(root, "link"));
    rmSync(join(root, "gone"));
    git("add", "-A");
    git("update-index", "--chmod=+x", "mode");
    git("update-index", "--add", "--cacheinfo", `160000,${base},sub`);
    git("commit", "-q", "-m", "parent");
    writeFileSync(join(root, "a b"), "staged\n");
    git("add", "-A");
    const record = { base, head: git("write-tree"), dirty: true };
    // A tree the index does not hold asks to stage it.
    const stale = { ...record, head: git("rev-parse", "HEAD^{tree}") };
    const expected = python(realBody, [
      ["real", root, record],
      ["real", root, stale],
    ]);
    const local = reviewGit(spawnExec, { cwd: root, env });
    const actual = [record, stale].map((row) => ["ok", bindStaged(local, row, {})]);
    assert.deepEqual(actual, expected);
    const [binding, staged] = actual.map(([, value]) => value);
    assert.equal((binding as Row | undefined)?.candidate_parent, git("rev-parse", "HEAD"));
    assert.ok(typeof staged === "string" && staged.startsWith("stage the reviewed tree"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function blobs(count: number, size: number, sep = " "): () => unknown {
  const oid = sha("1");
  const content = "x".repeat(size);
  const raw = Array.from({ length: count }, (_, i) =>
    [":100644", "100644", A, oid, `M\0p${i}\0`].join(sep),
  ).join("");
  const batch = `${oid} blob ${size}\n${content}\n`.repeat(count);
  const script = {
    "rev-parse": { out: `${C}\n` },
    "write-tree": { out: `${T}\n` },
    "diff-tree": { out: raw },
    "cat-file": { out: batch },
  };
  return () => bind({ base: A, head: T }, {}, script);
}

void test("the candidate digest takes linear work in entries, blob bytes, separators and paths", () => {
  assertLinear([
    ["entries", (n) => blobs(n, 8), 40_000],
    ["blob bytes", (n) => blobs(1, n), 8_000_000],
    ["separator run", (n) => blobs(1, 8, " ".repeat(n)), 2_000_000],
    [
      "path bytes",
      (n) => () =>
        bind(
          { base: A, head: T },
          {},
          {
            "rev-parse": { out: `${C}\n` },
            "write-tree": { out: `${T}\n` },
            "diff-tree": { out: `:100644 160000 ${A} ${B} M\0${"p".repeat(n)}\0` },
          },
        ),
      4_000_000,
    ],
    [
      "header line",
      (n) => () =>
        bind(
          { base: A, head: T },
          {},
          {
            "rev-parse": { out: `${C}\n` },
            "write-tree": { out: `${T}\n` },
            "diff-tree": { out: `:100644 100644 ${A} ${sha("1")} M\0p\0` },
            "cat-file": { out: `${sha("1")} blob ${" ".repeat(n)}4\ndata\n` },
          },
        ),
      4_000_000,
    ],
  ]);
});
