// The fact reader over real Git, for the values Node cannot hand to Git as Python does: every argument
// this slice builds from the state, the options, the checkout path or Git's own output. Python passes
// a str through `os.fsencode` (NUL is a ValueError, a lone surrogate outside U+DC80-U+DCFF a
// UnicodeEncodeError, and U+DC80-U+DCFF the raw byte) and reads Git's output as strict UTF-8; Node
// writes a lone surrogate as U+FFFD and reads bytes that are not UTF-8 as U+FFFD. Two checkouts make
// each substitution reach a different object: in both, `origin/\xff` is the base and `origin/U+FFFD`
// another commit, and the path `\xff` is one checkout while the path U+FFFD is the other.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { spawnExec } from "../../core/entry.ts";
import { reviewGit } from "../review/refs.ts";
import { canon } from "./policy-oracle.process.test.ts";
import {
  local as fake,
  python,
  REAL_ENV,
  type GatherCell,
  type Op,
  type PolicyCell,
} from "./target-gather-oracle.process.test.ts";

const top = mkdtempSync(join(tmpdir(), "ao-gather-git-"));
after(() => rmSync(top, { recursive: true, force: true }));

const ENV = {
  PATH: process.env.PATH ?? "",
  HOME: top,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "o",
  GIT_AUTHOR_EMAIL: "o@example.com",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "o",
  GIT_COMMITTER_EMAIL: "o@example.com",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};
// The checkouts write loose refs by hand, so they name the files backend, which a Git that defaults to
// reftable would not use. Git before 2.45 has no `--ref-format`: there nothing is built and the test
// is skipped.
const probe = spawnSync("git", ["init", "-q", "--ref-format=files", join(top, "probe")], {
  env: ENV,
  encoding: "utf8",
});
assert.ifError(probe.error);
const skip =
  probe.status !== 0 && probe.stderr.includes("ref-format")
    ? `this Git cannot name the files ref format: ${probe.stderr.split("\n")[0]}`
    : false;
const RAW = Buffer.from([0xff]);
const REPLACED = Buffer.from("\ufffd");

function git(cwd: string, args: readonly string[], input: Buffer | string = ""): string {
  const run = spawnSync("git", args, { cwd, env: ENV, input, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

/** A checkout: `head` on `base`, `origin`'s refs and its HEAD symref to `origin/<symref>`. */
function checkout(name: string, symref: Buffer, remotes = "") {
  const dir = join(top, name);
  if (skip !== false) return { dir, base: "", other: "", head: "" };
  mkdirSync(dir);
  git(dir, ["init", "-q", "--ref-format=files", "-b", "main"]);
  const commit = (message: string) => {
    git(dir, ["commit", "-q", "--allow-empty", "-m", `${name} ${message}`]);
    return git(dir, ["rev-parse", "HEAD"]);
  };
  const base = commit("base");
  const other = commit("other");
  git(dir, ["reset", "-q", "--hard", base]);
  const head = commit("head");
  git(dir, ["remote", "add", "origin", join(top, "absent")]);
  const prefix = Buffer.from("update refs/remotes/origin/");
  const update = (ref: Buffer, sha: string) =>
    Buffer.concat([prefix, ref, Buffer.from(` ${sha}\n`)]);
  const refs = [
    update(Buffer.from("main"), base),
    update(RAW, base),
    update(REPLACED, other),
    update(Buffer.from("é"), base),
  ];
  git(dir, ["update-ref", "--stdin"], Buffer.concat(refs));
  const target = Buffer.concat([
    Buffer.from("ref: refs/remotes/origin/"),
    symref,
    Buffer.from("\n"),
  ]);
  writeFileSync(join(dir, ".git", "refs", "remotes", "origin", "HEAD"), target);
  if (remotes !== "") appendFileSync(join(dir, ".git", "config"), Buffer.from(remotes, "latin1"));
  return { dir, base, other, head };
}

const x = checkout("x", RAW);
const y = checkout("y", REPLACED);
const named = (remote: string) => `[remote "${remote}"]\n\turl = ${join(top, "absent")}\n`;
// The raw byte 0xff, and U+FFFD as its UTF-8 bytes.
const raw = checkout("raw", Buffer.from("main"), named("\xff"));
const replaced = checkout("replaced", Buffer.from("main"), named("\xef\xbf\xbd"));
// With no policy at the tip, the refetch reads `promisor`; `config --bool` names a bad value on stderr.
const promisor = (value: string) => `[remote "origin"]\n\tpromisor = ${value}\n`;
const bad = checkout("bad", Buffer.from("main"), promisor("\xff"));
const lazy = checkout("lazy", Buffer.from("main"), promisor("true"));
if (skip === false) {
  symlinkSync(x.dir, Buffer.concat([Buffer.from(`${top}/`), RAW]));
  symlinkSync(y.dir, join(top, "\ufffd"));
}

const VALID: PolicyCell = {
  errors: [],
  invalid_fields: [],
  source_rel: ".agents/orchestration.md",
  fields: {},
  parsed: { "Repo-name": "o/r" },
  warnings: [],
  skill_hold: null,
};
const policy = Object.fromEntries(
  [x, y, raw, replaced].flatMap(({ base, other }) => [base, other].map((tip) => [tip, VALID])),
);

/** The TypeScript answer with Git itself run in the cell's checkout. */
const local = (op: Op) => fake(op, reviewGit(spawnExec, { cwd: op[1].root, env: REAL_ENV }));

type Cell = {
  root?: string;
  state?: GatherCell["state"];
  a?: GatherCell["a"];
  assets?: GatherCell["assets"];
};
const on = (repo: { dir: string; base: string; head: string }, cell: Cell = {}): Op => [
  "gather",
  {
    root: repo.dir,
    assets: {},
    state: null,
    git: {},
    ls_remote: {},
    policy,
    forge_state: null,
    forge_remotes: [],
    real: true,
    ...cell,
    a: { head: repo.head, ref: "", ...cell.a },
  } satisfies GatherCell,
];
const branch = (baseRef: string, base = x.base) => on(x, { state: { base_ref: baseRef, base } });
const path = (root: string) => on(x, { root, state: { base_ref: "main", base: x.base } });

const title =
  "arguments and output Node cannot pass to Git as Python does defer; the rest match real Git";
void test(title, (t) => {
  // capability: Git must support the files ref format
  if (skip !== false) return t.skip(skip);
  const differ: Op[] = [
    branch("\ud800"),
    branch("a\u0000b"),
    branch("\udcff"),
    on(x),
    path(`${top}/\udcff`),
    path(`${top}/\ud800`),
    path(`${top}/a\u0000b`),
    on(bad),
  ];
  const same: Op[] = [
    branch("main"),
    branch("\ufffd"),
    branch("é"),
    on(y),
    on(raw),
    on(replaced),
    on(lazy),
    on(x, { a: { head: "\ud800" } }),
    on(x, { a: { head: "a\u0000b" } }),
    on(y, { a: { base: "\ud800" } }),
    on(y, { a: { base: "a\u0000b" } }),
    branch("main", "\ud800"),
    on(y, { assets: { preferences: { prod_remote: "\ud800" } } }),
  ];
  const expected = python([...differ, ...same]).map((want) => JSON.stringify(want));
  const unreadable = (kind: string) => `target facts are unreadable (${kind}`;
  const pythonSays = [
    unreadable("UnicodeEncodeError"),
    unreadable("ValueError: embedded null byte"),
    `"tip":"${x.base}","fresh":true,"effective":{"Repo-name":"o/r"},"error":"","warnings":[]`,
    unreadable("UnicodeDecodeError"),
    `"head":"${x.head}"`,
    unreadable("UnicodeEncodeError"),
    unreadable("ValueError: embedded null byte"),
    unreadable("UnicodeDecodeError"),
  ];
  for (const [at, op] of differ.entries()) {
    const want = expected[at] ?? "";
    assert.ok(want.includes(pythonSays[at] ?? "?"), want);
    assert.deepEqual(local(op), ["defer"], want);
  }
  for (const [at, op] of same.entries()) {
    const want = expected[differ.length + at] ?? "";
    assert.equal(canon(local(op)), canon(JSON.parse(want)), want);
  }
  // `origin/U+FFFD` is the other commit, which Python reaches only from U+FFFD itself.
  assert.ok((expected[differ.length + 1] ?? "").includes("local origin/\ufffd differs"));
  assert.ok(
    expected.some((want) => want.includes("-c remote.origin.partialclonefilter= fetch --refetch")),
  );
});
