// Split suggestions when the v3+ monolith guard blocks (#617 B3c-1, review round 1 B1): every path
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

// Git can check out lands in a group, whatever its shape; the rest are counted with a reason, and
// at most MAX_SPLIT_GROUPS groups are listed, with the others counted, in text and JSON alike.
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { openStateStore, recordInferredLineage } from "../state-store/entry.ts";
import { printable } from "./lineage-section.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
type Split = {
  groups: { prefix: string; files: string[] }[];
  leftOut: { files: number; reason: string }[];
};
type Section = { status: string; depth?: number; guard?: { allow: boolean }; split?: Split | null };

function repository(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-review-pack-split-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const git = (args: readonly string[], input?: Uint8Array) => {
    const config = ["user.name=Test", "user.email=test@example.com", "commit.gpgsign=false"];
    const result = spawnSync("git", [...config.flatMap((pair) => ["-c", pair]), ...args], {
      cwd,
      ...(input === undefined ? {} : { input }),
    });
    assert.equal(result.status, 0, result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const write = (path: string, lines: number) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), "export const v = 1;\n".repeat(lines));
  };
  const commit = (message: string) => {
    git(["add", "-A"]);
    git(["commit", "-q", "--allow-empty", "-m", message]);
    return git(["rev-parse", "HEAD"]);
  };
  git(["init", "-q"]);
  return { cwd, git, write, commit, stateDb: join(root, "state.sqlite") };
}

/** Two closed PRs with these production files at 700 LOC each, so PR 3 sits at depth 2. */
function lineage(stateDb: string, files: readonly string[], base: string, head: string): void {
  const store = openStateStore(stateDb, { nowMs: 1 });
  const closing = { repo: "owner/repo", prodFiles: files, prodLoc: 700, linkedIssues: [] };
  recordInferredLineage(store, { ...closing, prRef: "1", closedHeadSha: base, nowMs: 1 });
  recordInferredLineage(store, { ...closing, prRef: "2", closedHeadSha: head, nowMs: 2 });
  store.close();
}

function pack(cwd: string, stateDb: string, base: string, head: string) {
  const { AO_NO_DAEMON: _daemon, AO_ENGINE: _engine, ...env } = process.env;
  const args = ["review-pack", "--sieve-only", "--base", base, "--head", head];
  const run = (...extra: string[]) => {
    const flags = ["--repo", "owner/repo", "--pr", "3", "--state-db", stateDb, ...extra];
    const result = spawnSync(process.execPath, [cli, ...args, ...flags], {
      cwd,
      encoding: "utf8",
      env,
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const json = (JSON.parse(run("--json")) as { lineage?: Section }).lineage;
  assert.equal(json?.guard?.allow, false, JSON.stringify(json));
  const text = run().trimEnd().split("\n");
  // printable() leaves a character as it is unless it is a control the report must escape.
  for (const line of text) {
    assert.ok(line.length <= 2001, line.slice(0, 80));
    for (const char of line) assert.equal(printable(char), char, line.slice(0, 80));
  }
  return { split: json.split, text };
}

const lines = (count: number, noun = "file") => `${count} ${noun}${count === 1 ? "" : "s"}`;
const groupLine = (prefix: string, files: readonly string[]) =>
  printable(`Split group ${prefix}: ${lines(files.length)} (${files.join(", ")})`);
const byPrefix = (a: { prefix: string }, b: { prefix: string }) =>
  a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0;

void test("a blocked guard suggests a group for a root file named a:b.ts (r1 B1)", (t) => {
  const { cwd, write, commit, stateDb } = repository(t);
  const base = commit("base");
  write("a:b.ts", 700);
  const head = commit("head");
  lineage(stateDb, ["a:b.ts"], base, head);
  const { split, text } = pack(cwd, stateDb, base, head);
  assert.deepEqual(split, { groups: [{ prefix: ".", files: ["a:b.ts"] }], leftOut: [] });
  assert.ok(text.includes("Split group .: 1 file (a:b.ts)"), text.join("\n"));
});

// One row per path shape: [path, expected group prefix]. Each is a path Git checks out on Linux.
const long = `long/${`${"d".repeat(200)}/`.repeat(12)}x.ts`;
const shapes: [string, string][] = [
  ["a:b.ts", "."],
  ["C:/x.ts", "C:"],
  ["my dir/x.ts", "my dir"],
  [`q"u'ote/x.ts`, `q"u'ote`],
  ["café/ü.ts", "café"],
  ["\u{1f600}/x.ts", "\u{1f600}"],
  ["new\nline/x.ts", "new\nline"],
  ["-rf/x.ts", "-rf"],
  ["--help/x.ts", "--help"],
  ["back\\slash/x.ts", "back\\slash"],
  [long, "long"],
  ["ctl\u0001/x.ts", "ctl\u0001"],
  ["\u001b[31mred/x.ts", "\u001b[31mred"],
  ["del\u007f\u0085/x.ts", "del\u007f\u0085"],
  ["sep\u2028/x.ts", "sep\u2028"],
];

void test("every path shape Git can check out is grouped, in JSON exactly and in text escaped", (t) => {
  const { cwd, write, commit, stateDb } = repository(t);
  const base = commit("base");
  for (const [path] of shapes) write(path, 50);
  const head = commit("head");
  lineage(
    stateDb,
    shapes.map(([path]) => path),
    base,
    head,
  );
  const { split, text } = pack(cwd, stateDb, base, head);
  const groups = shapes.map(([path, prefix]) => ({ prefix, files: [path] })).sort(byPrefix);
  assert.deepEqual(split, { groups, leftOut: [] });
  for (const [path, prefix] of shapes) {
    const expected = groupLine(prefix, [path]);
    assert.ok(text.includes(expected), `${JSON.stringify(path)}: ${expected.slice(0, 80)}`);
  }
  assert.ok(groupLine("long", [long]).endsWith("…"));
});

void test("at most 20 groups are listed and the rest are counted in text and JSON", (t) => {
  const { cwd, write, commit, stateDb } = repository(t);
  const base = commit("base");
  const dirs = Array.from({ length: 25 }, (_, index) => `g${String(index).padStart(2, "0")}`);
  // The groups past the cap hold two files each, so the count is of files, not of groups.
  const paths = dirs.flatMap((dir, index) =>
    index < 20 ? [`${dir}/x.ts`] : [`${dir}/x.ts`, `${dir}/y.ts`],
  );
  for (const path of paths) write(path, 30);
  const head = commit("head");
  lineage(stateDb, paths, base, head);
  const { split, text } = pack(cwd, stateDb, base, head);
  assert.deepEqual(
    split?.groups,
    dirs.slice(0, 20).map((prefix) => ({ prefix, files: [`${prefix}/x.ts`] })),
  );
  assert.deepEqual(split.leftOut, [{ files: 10, reason: "in 5 more groups after the first 20" }]);
  assert.ok(text.includes("Split group g19: 1 file (g19/x.ts)"));
  assert.ok(!text.some((line) => line.startsWith("Split group g20")));
  assert.ok(text.includes("Split groups leave out 10 files: in 5 more groups after the first 20"));
});

void test("paths Git cannot check out are counted with a reason, never dropped silently", (t) => {
  const { cwd, git, write, commit, stateDb } = repository(t);
  const base = commit("base");
  write("ok/x.ts", 700);
  git(["add", "ok/x.ts"]);
  const okTree = git(["write-tree", "--prefix=ok/"]);
  git(["reset", "-q", "--hard", base]);
  // A crafted commit: blobs named "." and ".git" at the top, a/./b.ts and a/.Git/b.ts (F2 of
  // #1539: Git's read-tree refuses a ".git" segment in any case). Git lists all four in numstat.
  const blob = git(["hash-object", "-w", "--stdin"], Buffer.from("export const v = 1;\n"));
  const raw = (entries: [string, string, string][]) =>
    git(
      ["hash-object", "-t", "tree", "-w", "--literally", "--stdin"],
      Buffer.concat(
        entries.map(([mode, name, oid]) =>
          Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(oid, "hex")]),
        ),
      ),
    );
  const dot = raw([["100644", "b.ts", blob]]);
  const a = raw([
    ["40000", ".", dot],
    ["40000", ".Git", dot],
  ]);
  const top = raw([
    ["100644", ".", blob],
    ["100644", ".git", blob],
    ["40000", "a", a],
    ["40000", "ok", okTree],
  ]);
  const head = git(["commit-tree", top, "-p", base, "-m", "crafted"]);
  lineage(stateDb, [".", ".git", "a/./b.ts", "a/.Git/b.ts", "ok/x.ts"], base, head);
  const { split, text } = pack(cwd, stateDb, base, head);
  const reason =
    'not paths Git can check out (absolute, or with an empty, ".", ".." or ".git" segment, ".git" in any letter case)';
  assert.deepEqual(split, {
    groups: [{ prefix: "ok", files: ["ok/x.ts"] }],
    leftOut: [{ files: 4, reason }],
  });
  assert.ok(text.includes(`Split groups leave out 4 files: ${reason}`), text.join("\n"));
});
