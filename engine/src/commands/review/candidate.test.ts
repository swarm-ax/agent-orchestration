// Literal cases for binding a staged candidate tree (cases.md B4e detail: CA1-CA5), over a fake git.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { bindStaged } from "./entry.ts";
import type { Git, Row } from "./entry.ts";

const sha = (char: string) => char.repeat(40);
const [A, B, C, T] = [sha("a"), sha("b"), sha("c"), sha("e")];
const STALE = "record a committed review with a new --run-id and --head COMMIT_SHA";
const STAGE = "stage the reviewed tree and rerun review-round with its git write-tree SHA";
const RESTORE = "restore the reviewed tree and blobs and rerun review-round";
const bytes = (text: string) => Buffer.from(text, "latin1");

interface Answer {
  readonly code?: number;
  readonly out?: Buffer;
}
type Script = Partial<Record<"rev-parse" | "write-tree" | "diff-tree" | "cat-file", Answer>>;

function fakeGit(script: Script) {
  const calls: [string, string][] = [];
  const git: Git = (args, input) => {
    const verb = args.find((arg) => !arg.startsWith("-")) as keyof Script;
    calls.push([args.join(" "), input === undefined ? "" : Buffer.from(input).toString("latin1")]);
    const { code = 0, out = Buffer.alloc(0) } = script[verb] ?? {};
    const text = out.toString("utf8");
    return { code, stdoutBytes: out, stdout: text, stderr: "", text };
  };
  return { calls, git };
}

const record: Row = { base: A, head: T, dirty: true };
const ok: Script = {
  "rev-parse": { out: bytes(`${C}\n`) },
  "write-tree": { out: bytes(`${T}\n`) },
};
const raw = (...entries: [string, string, string][]) =>
  bytes(entries.map(([mode, oid, path]) => `:100644 ${mode} ${A} ${oid} M\0${path}\0`).join(""));
const object = (oid: string, content: string, kind = "blob") =>
  `${oid} ${kind} ${Buffer.byteLength(content, "latin1")}\n${content}\n`;

function digest(base: string, tree: string, entries: [string, string, Buffer][]) {
  const hash = createHash("sha256").update(`${base}\0${tree}\0`);
  for (const [path, mode, content] of entries)
    hash.update(Buffer.concat([bytes(path), Buffer.from([0]), bytes(mode), content]));
  return hash.digest("hex");
}
const sum = (text: string) => createHash("sha256").update(bytes(text)).digest();

void test("a repeated candidate turn keeps the binding the first turn recorded (CA1, CA2)", () => {
  const { calls, git } = fakeGit({});
  const bound = { candidate_parent: C, candidate_sha256: "f".repeat(64) };
  assert.deepEqual(bindStaged(git, record, bound), {});
  // Python len() counts code points, not UTF-16 units.
  for (const text of ["é".repeat(64), "\u{1F600}".repeat(64)])
    assert.deepEqual(bindStaged(git, record, { ...bound, candidate_sha256: text }), {});
  assert.deepEqual(calls, []);
  for (const stale of [
    { ...bound, candidate_parent: "bogus" },
    { ...bound, candidate_parent: C.toUpperCase() },
    { ...bound, candidate_parent: 7 },
    { ...bound, candidate_sha256: "f".repeat(63) },
    { ...bound, candidate_sha256: null },
    { result: "clean" },
  ])
    assert.equal(bindStaged(git, record, stale), STALE, JSON.stringify(stale));
});

void test("the staged tree must be HEAD's index (CA3)", () => {
  const unborn = fakeGit({ "rev-parse": { code: 128 } });
  // No HEAD commit: Python stops before write-tree and before reading the head.
  assert.equal(bindStaged(unborn.git, {}, {}), STAGE);
  assert.deepEqual(
    unborn.calls.map(([args]) => args),
    [`rev-parse --verify --end-of-options HEAD^{commit}`],
  );
  for (const tree of [
    { code: 1, out: bytes(`${T}\n`) },
    { out: bytes(`${B}\n`) },
    { out: bytes(T) },
  ])
    assert.equal(bindStaged(fakeGit({ ...ok, "write-tree": tree }).git, record, {}), STAGE);
  assert.throws(() => bindStaged(fakeGit(ok).git, { base: A }, {}), TypeError);
  assert.throws(() => bindStaged(fakeGit(ok).git, { base: A, head: 7 }, {}), TypeError);
});

void test("the candidate digest hashes each changed path, mode and blob (CA5)", () => {
  const blob = sha("1");
  const script: Script = {
    ...ok,
    "diff-tree": {
      out: raw(
        ["100644", blob, "a b\nc"],
        ["000000", "0".repeat(40), "gone"],
        ["160000", B, "sub"],
      ),
    },
    "cat-file": { out: bytes(object(blob, "x\0y")) },
  };
  const { calls, git } = fakeGit(script);
  const expected = digest(A, T, [
    ["a b\nc", "100644", sum("x\0y")],
    ["gone", "000000", createHash("sha256").update("0".repeat(40)).digest()],
    ["sub", "160000", createHash("sha256").update(B).digest()],
  ]);
  assert.deepEqual(bindStaged(git, record, {}), {
    candidate_parent: C,
    candidate_sha256: expected,
  });
  assert.deepEqual(calls.slice(2), [
    [`diff-tree --raw -r -z --no-abbrev --no-renames --ignore-submodules=none ${A} ${T} --`, ""],
    ["cat-file --batch", `${blob}\n`],
  ]);
  // An empty diff still runs the batch with no requests.
  const empty = fakeGit({ ...ok, "cat-file": { out: Buffer.alloc(0) } });
  assert.deepEqual(bindStaged(empty.git, record, {}), {
    candidate_parent: C,
    candidate_sha256: digest(A, T, []),
  });
  assert.deepEqual(empty.calls.at(-1), ["cat-file --batch", ""]);
});

void test("any diff or batch the digest cannot read asks to restore the tree (CA4)", () => {
  const blob = sha("1");
  const diff = { out: raw(["100644", blob, "f"]) };
  const good = object(blob, "data");
  const broken: Script[] = [
    { "diff-tree": { code: 128 } },
    { "diff-tree": { out: bytes(`:100644 100644 ${A} ${blob} M\0`) } },
    { "diff-tree": { out: bytes(`:100644 100644 ${A} ${blob}\0f\0`) } },
    { "diff-tree": diff, "cat-file": { out: bytes(`${blob} missing\n`) } },
    { "diff-tree": diff, "cat-file": { out: bytes(object(sha("2"), "data")) } },
    { "diff-tree": diff, "cat-file": { out: bytes(object(blob, "data", "tree")) } },
    { "diff-tree": diff, "cat-file": { out: bytes(`${blob} blob 9\ndata\n`) } },
    { "diff-tree": diff, "cat-file": { out: bytes(`${blob} blob 4\ndata`) } },
    { "diff-tree": diff, "cat-file": { out: bytes(`${blob} blob 4\ndataX`) } },
    { "diff-tree": diff, "cat-file": { out: bytes(`${good}\n`) } },
    { "diff-tree": diff, "cat-file": { out: bytes(good), code: 1 } },
    { "diff-tree": diff, "cat-file": { out: Buffer.alloc(0) } },
    { "diff-tree": diff, "cat-file": { out: bytes(`${blob} blob x4\ndata\n`) } },
  ];
  for (const script of broken)
    assert.equal(
      bindStaged(fakeGit({ ...ok, ...script }).git, record, {}),
      RESTORE,
      JSON.stringify(script),
    );
  assert.throws(() => bindStaged(fakeGit(ok).git, { head: T }, {}), TypeError);
  assert.throws(() => bindStaged(fakeGit(ok).git, { base: null, head: T }, {}), TypeError);
});
