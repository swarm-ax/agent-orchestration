// `scope --ref` labels that Python files under a cleaned key with a local identity.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { runScopeCommand } from "./scope-cli.ts";

const scripts = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const box = mkdtempSync(join(tmpdir(), "ao-scope-ref-"));
after(() => rmSync(box, { recursive: true, force: true }));
const home = join(box, "home");
const repo = join(box, "widget");
mkdirSync(home);
mkdirSync(repo);
const env = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  XDG_STATE_HOME: join(home, "state"),
  AO_HOST_ID: "fixture",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "f",
  GIT_AUTHOR_EMAIL: "f@example.invalid",
  GIT_COMMITTER_NAME: "f",
  GIT_COMMITTER_EMAIL: "f@example.invalid",
};
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
git("init", "-q", "-b", "main", "--template=");
git("commit", "-q", "--allow-empty", "-m", "base");
const base = git("rev-parse", "HEAD");
git("commit", "-q", "--allow-empty", "-m", "head");
const head = git("rev-parse", "HEAD");
git("remote", "add", "origin", "https://github.com/acme/widget.git");

let boxes = 0;
function run(ref: string, ledger: string, effort = "high") {
  const argv = [
    "--base",
    base,
    "--head",
    head,
    "--ref",
    ref,
    "--ledger",
    ledger,
    "--now",
    "2026-12-01T00:00:00Z",
    "--author-role",
    "implementer",
    "--author",
    `claude:claude-opus-5-5@${effort}`,
  ];
  return { argv, result: runScopeCommand(argv, { cwd: repo, env }) };
}
function seeded(rows: readonly object[]): string {
  const path = join(box, `ledger-${String(boxes++)}.jsonl`);
  writeFileSync(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  return path;
}
type Row = Record<string, unknown>;
const rows = (path: string): Row[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Row);

const local = (id: string) => ({ version: 1, kind: "local", namespace: "widget", local_id: id });
const WIRED: readonly (readonly [string, string, object])[] = [
  ["a/b", "a-b", local("a/b")],
  ["item 1", "item-1", local("item 1")],
  ["fix:x", "fix:x", local("fix:x")],
  ["é x", "x", local("é x")],
];

for (const [ref, filed, identity] of WIRED)
  void test(`scope files --ref ${ref} as ${filed}`, () => {
    const path = seeded([]);
    const { result } = run(ref, path);
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(
      result.stdout,
      `implementation receipt: ${filed} ${base}..${head}; implementer anthropic\naction: ok\n`,
    );
    const [row, ...more] = rows(path);
    assert.deepEqual([more.length, row?.ref, row?.ref_identity], [0, filed, identity]);
  });

void test("scope repeats a plain label once and refuses another author", () => {
  const path = seeded([]);
  const first = run("a/b", path).result;
  assert.deepEqual(run("a/b", path).result, first);
  const other = run("a/b", path, "low").result;
  assert.equal(other.status === "handled" && other.exitCode, 1);
  assert.equal(rows(path).length, 1);
});

const receipt = (ref: string, identity?: object, event = "implementation") => ({
  event,
  repo: "widget",
  ref,
  base,
  head,
  ...(identity === undefined ? {} : { ref_identity: identity }),
});
const DEFERRED: readonly (readonly [string, readonly object[]])[] = [
  ["a b", [receipt("a-b", local("a/b"))]],
  ["a-b", [receipt("a-b", local("a/b"))]],
  ["a/b", [receipt("a-b")]],
  ["a/b", [receipt("a/b")]],
  ["a/b", [receipt("old", local("a/b"))]],
  ["a-b", [receipt("a b", undefined, "review-cap")]],
  ["a/b", [receipt("a_b", local("a//b"), "review-round")]],
  ...[
    " pad ",
    "x#1",
    "#12",
    "12",
    "pr-3",
    "PR 3",
    "acme/widget#4",
    "./x",
    "a\tb",
    "x".repeat(64),
  ].map((ref) => [ref, []] as const),
];
void test("scope defers unmodelled and colliding spellings without writing", () => {
  for (const [ref, seed] of DEFERRED) {
    const path = seeded(seed);
    const before = readFileSync(path, "utf8");
    assert.equal(run(ref, path).result.status, "defer", JSON.stringify(ref));
    assert.equal(readFileSync(path, "utf8"), before, ref);
  }
});

const DRIVER = String.raw`
import contextlib, io, json, sys, uuid
sys.path.insert(0, sys.argv[1])
uuid.uuid4 = lambda: uuid.UUID(hex="0" * 32)
import orch
out = io.StringIO()
with contextlib.redirect_stdout(out):
    code = orch.main(json.loads(sys.argv[2]))
sys.stdout.write(json.dumps([code, out.getvalue()]))
`;

const HISTORY: readonly (readonly object[])[] = [
  [],
  [receipt("topic", local("topic")), receipt("topic", local("topic"), "review-round")],
  [receipt("legacy", undefined, "select"), receipt("#7", undefined, "review-round")],
  [receipt("a-b", local("a-b"), "review-round"), receipt("pr-9", undefined, "complete")],
];

void test("every spelling the port answers matches Python over an existing history", () => {
  let handled = 0;
  for (const [ref] of WIRED)
    for (const history of HISTORY) {
      const path = seeded(history);
      const { argv, result } = run(ref, path);
      if (result.status === "defer") continue;
      handled++;
      const written = rows(path).slice(history.length);
      writeFileSync(path, history.map((row) => `${JSON.stringify(row)}\n`).join(""));
      const py = spawnSync("python3", ["-c", DRIVER, scripts, JSON.stringify(["scope", ...argv])], {
        cwd: repo,
        env: { ...env, AO_ENGINE: "python" },
        encoding: "utf8",
      });
      assert.equal(py.status, 0, py.stderr);
      assert.deepEqual(JSON.parse(py.stdout), [result.exitCode, result.stdout], `${ref} ${path}`);
      const expected = rows(path).slice(history.length);
      const stable = (all: Row[]) => all.map((row) => ({ ...row, idempotency_key: undefined }));
      assert.deepEqual(stable(written), stable(expected), `${ref} ${path}`);
    }
  assert.ok(handled >= WIRED.length * 3, String(handled));
});
