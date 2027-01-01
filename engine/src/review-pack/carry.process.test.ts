// The certified-blob carry end to end (#617 B3c-2, #1329 audit P2-1): review-pack observes the
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

// pack's blobs at the pinned head, collapses the files an admissible donor certified, and says
// which files the carry leaves out and why, or why the carry is unavailable.
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { testCliEntry } from "../../tooling/test-cli-entry.ts";
import {
  openStateStore,
  recordCertifiedBlob,
  recordInferredLineage,
} from "../state-store/entry.ts";
import { hermeticRange } from "./hermetic-git.ts";
import { observeBlobs } from "./observed-blobs.ts";

const cli = testCliEntry();
const repo = "owner/repo";
type Carried = { path: string; donorPrRef: string; verifiedHeadSha: string };
type Carry = {
  status: string;
  certified?: Carried[];
  leftOut?: unknown[];
  reason?: string;
  action?: string;
};
type Collapsed = { path: string; reason: string; certifiedBy?: { prRef: string; headSha: string } };
type Output = {
  pack?: { sections: { production: { path: string }[]; collapsed: Collapsed[] } };
  lineage?: { status: string; carry?: Carry | null };
};

function repository(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-review-pack-carry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  const git = (...args: string[]) => {
    const config = ["user.name=Test", "user.email=test@example.com", "commit.gpgsign=false"];
    const result = spawnSync("git", [...config.flatMap((pair) => ["-c", pair]), ...args], {
      cwd,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (path: string, text = "export const v = 1;\n") => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  return { root, cwd, write, commit, stateDb: join(root, "state.sqlite") };
}

/** Records PR `prRef`'s certification of `paths` at `head`, as the collector observes them. */
function certify(stateDb: string, range: [string, string, string], prRef: string, paths: string[]) {
  const [cwd, base, head] = range;
  const store = openStateStore(stateDb, { nowMs: 1 });
  for (const blob of observeBlobs(hermeticRange(base, head, { cwd, env: process.env }), paths))
    recordCertifiedBlob(store, { repo, prRef, ...blob, verifiedHeadSha: head, createdAtMs: 1 });
  store.close();
}

function pack(
  cwd: string,
  stateDb: string,
  pr: string,
  base: string,
  head: string,
  ...extra: string[]
) {
  const { AO_NO_DAEMON: _daemon, AO_ENGINE: _engine, ...env } = process.env;
  const path = extra[0]?.startsWith("PATH=") === true ? extra.shift()?.slice(5) : env.PATH;
  const args = ["review-pack", "--base", base, "--head", head, "--repo", repo, "--pr", pr];
  const run = (...flags: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args, "--state-db", stateDb, ...flags], {
      cwd,
      encoding: "utf8",
      env: { ...env, PATH: path },
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  return { json: JSON.parse(run("--json", ...extra)) as Output, text: run(...extra).split("\n") };
}

const collapsed = (output: Output) =>
  (output.pack?.sections.collapsed ?? []).map(({ path, reason, certifiedBy }) => [
    path,
    reason,
    certifiedBy?.prRef,
  ]);

void test("a PR's own pending certification collapses its file; a high-risk one stays (K1, D2)", (t) => {
  const { cwd, write, commit, stateDb } = repository(t);
  write("README.md", "# r\n");
  const base = commit("base");
  for (const path of ["src/a.ts", "src/b.ts", "src/auth/c.ts"]) write(path);
  const head = commit("head");
  certify(stateDb, [cwd, base, head], "5", ["src/a.ts", "src/auth/c.ts"]);
  const { json, text } = pack(cwd, stateDb, "5", base, head);
  const own = (path: string) => ({ path, donorPrRef: "5", verifiedHeadSha: head });
  assert.deepEqual(json.lineage?.carry, {
    status: "checked",
    certified: [own("src/a.ts"), own("src/auth/c.ts")],
    leftOut: [],
  });
  assert.deepEqual(collapsed(json), [["src/a.ts", "certified", "5"]]);
  assert.deepEqual(
    json.pack?.sections.production.map(({ path }) => path),
    ["src/auth/c.ts", "src/b.ts"],
  );
  const line =
    "Lineage carry: 2 certified files from earlier reviews; the pack collapses all but high-risk ones";
  assert.ok(text.includes(line), text.join("\n"));
  assert.ok(text.includes(`    "src/a.ts" (certified in PR 5 at ${head})`), text.join("\n"));
});

void test("a follow-up PR carries its parent's sealed certification, never another PR's pending one", (t) => {
  const { cwd, write, commit, stateDb } = repository(t);
  write("README.md", "# r\n");
  const base = commit("base");
  for (const path of ["src/a.ts", "src/b.ts"]) write(path, "export const v = 1;\n".repeat(40));
  const head = commit("head");
  certify(stateDb, [cwd, base, head], "1", ["src/a.ts"]);
  certify(stateDb, [cwd, base, head], "9", ["src/b.ts"]);
  const store = openStateStore(stateDb, { nowMs: 2 });
  const files = { prodFiles: ["src/a.ts", "src/b.ts"], prodLoc: 80, linkedIssues: [] };
  recordInferredLineage(store, { repo, prRef: "1", closedHeadSha: head, nowMs: 2, ...files });
  store.close();
  const { json } = pack(cwd, stateDb, "2", base, head);
  assert.deepEqual(json.lineage?.carry, {
    status: "checked",
    certified: [{ path: "src/a.ts", donorPrRef: "1", verifiedHeadSha: head }],
    leftOut: [],
  });
  assert.deepEqual(collapsed(json), [["src/a.ts", "certified", "1"]]);
});

void test("a leading U+FEFF stays in a name: no deleted path or renamed sibling reuses a certification (F1)", (t) => {
  const { cwd, write, commit, stateDb } = repository(t);
  for (const path of ["src/a.ts", "lib/a.ts"]) write(path, "base\n");
  const base = commit("base");
  for (const path of ["src/a.ts", "lib/a.ts"]) write(path, "original\n");
  write("lib/b.ts", "sibling\n");
  const donor = commit("donor");
  certify(stateDb, [cwd, base, donor], "5", ["src/a.ts", "lib/a.ts"]);
  // src/a.ts is deleted (its content moves to "\uFEFFa.ts"); lib/a.ts's sibling is renamed.
  renameSync(join(cwd, "src/a.ts"), join(cwd, "src/\uFEFFa.ts"));
  renameSync(join(cwd, "lib/b.ts"), join(cwd, "lib/\uFEFFb.ts"));
  const head = commit("head");
  const { json } = pack(cwd, stateDb, "5", base, head);
  assert.deepEqual(json.lineage?.carry, { status: "checked", certified: [], leftOut: [] });
  assert.deepEqual(collapsed(json), []);
  const production = (json.pack?.sections.production ?? []).map(({ path }) => path);
  for (const path of ["src/a.ts", "src/\uFEFFa.ts", "lib/a.ts", "lib/\uFEFFb.ts"])
    assert.ok(production.includes(path), `${path} not in ${production.join(", ")}`);
});

void test("a certified file never hides a binary or mode-only file whose name ends in it (r2 F5)", async (t) => {
  for (const change of ["binary", "mode"] as const)
    await t.test(change, (tt) => {
      const { cwd, write, commit, stateDb } = repository(tt);
      write("src/a.ts", "base\n");
      if (change === "mode") write("x b/src/a.ts", "unchanged\n");
      const base = commit("base");
      write("src/a.ts", "original\n");
      const donor = commit("donor");
      certify(stateDb, [cwd, base, donor], "5", ["src/a.ts"]);
      // Git prints "diff --git a/x b/src/a.ts b/x b/src/a.ts" and no ---/+++ lines for these.
      if (change === "binary") write("x b/src/a.ts", "\0different");
      else chmodSync(join(cwd, "x b/src/a.ts"), 0o755);
      const head = commit("head");
      const { json } = pack(cwd, stateDb, "5", base, head);
      assert.deepEqual(collapsed(json), [["src/a.ts", "certified", "5"]]);
      assert.deepEqual(
        json.pack?.sections.production.map(({ path }) => path),
        ["x b/src/a.ts"],
      );
    });
});

// One row per path shape: whether a certification can be stored for it (Python parity).
const shapes: [string, boolean][] = [
  ["a:b.ts", false],
  ["C:/x.ts", false],
  ["back\\slash/x.ts", false],
  ["mid:colon/x.ts", true],
  ["my dir/x.ts", true],
  [`q"u'ote/x.ts`, true],
  ["café/ü.ts", true],
  ["\u{1f600}/x.ts", true],
  ["new\nline/x.ts", true],
  ["-rf/x.ts", true],
  [`long/${`${"d".repeat(200)}/`.repeat(12)}x.ts`, true],
  ["ctl\u0001/x.ts", true],
  ["\u001b[31mred/x.ts", true],
  ["del\u007f\u0085/x.ts", true],
  ["sep\u2028/x.ts", true],
];

void test("every path shape is collapsed when certified, or counted with the reason it is not", (t) => {
  const { cwd, write, commit, stateDb } = repository(t);
  write("README.md", "# r\n");
  const base = commit("base");
  for (const [path] of shapes) write(path);
  const head = commit("head");
  const paths = shapes.map(([path]) => path);
  certify(stateDb, [cwd, base, head], "5", paths);
  const { json, text } = pack(cwd, stateDb, "5", base, head);
  const stored = shapes.filter(([, ok]) => ok).map(([path]) => path);
  const sorted = (list: string[]) => [...list].sort();
  assert.deepEqual(
    sorted((json.lineage?.carry?.certified ?? []).map(({ path }) => path)),
    sorted(stored),
  );
  assert.deepEqual(sorted(collapsed(json).map(([path]) => path ?? "")), sorted(stored));
  const refused = shapes.filter(([, ok]) => !ok).map(([path]) => path);
  assert.deepEqual(
    sorted((json.pack?.sections.production ?? []).map(({ path }) => path)),
    sorted(refused),
  );
  const reason =
    'names a certification is never stored for (a drive-like "X:" prefix, a backslash, or an empty, "." or ".." segment)';
  assert.deepEqual(json.lineage?.carry?.leftOut, [{ files: 3, reason }]);
  assert.ok(text.includes(`Lineage carry leaves out 3 files: ${reason}`), text.join("\n"));
});

void test("a failing collector or store leaves the pack whole and says why (C19, C20, K6)", (t) => {
  const { root, cwd, write, commit, stateDb } = repository(t);
  write("README.md", "# r\n");
  const base = commit("base");
  write("src/a.ts");
  const head = commit("head");
  certify(stateDb, [cwd, base, head], "5", ["src/a.ts"]);
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const shim = join(root, "shim");
  mkdirSync(shim);
  const log = join(root, "git.log");
  const script = `#!/bin/sh\necho "$@" >> '${log}'\nfor a; do [ "$a" = ls-tree ] && { echo 'shim refuses ls-tree' >&2; exit 1; }; done\nexec '${real}' "$@"\n`;
  writeFileSync(join(shim, "git"), script);
  chmodSync(join(shim, "git"), 0o755);
  const shimmed = `PATH=${shim}:${process.env.PATH ?? ""}`;
  const failing = pack(cwd, stateDb, "5", base, head, shimmed);
  const carry = failing.json.lineage?.carry;
  assert.equal(carry?.status, "unavailable", JSON.stringify(carry));
  const reason = carry.reason ?? "";
  assert.ok(reason.startsWith("certified blobs unreadable: git ls-tree "), reason);
  assert.ok(reason.endsWith("failed: shim refuses ls-tree"), reason);
  assert.equal(carry.action, "review the pack as is: no file is collapsed as certified");
  assert.deepEqual(collapsed(failing.json), []);
  assert.ok(failing.text.some((line) => line.startsWith("Lineage carry unavailable: ")));
  rmSync(log);
  const sieve = pack(cwd, stateDb, "5", base, head, shimmed, "--sieve-only");
  assert.equal(sieve.json.lineage?.carry, null);
  assert.ok(!readFileSync(log, "utf8").includes("ls-tree"));
  const store = openStateStore(stateDb, { nowMs: 3 });
  store.tx((db) => db.exec("DROP TABLE certified_blobs"));
  store.close();
  const dropped = pack(cwd, stateDb, "5", base, head).json;
  const refused = dropped.lineage?.carry;
  assert.equal(refused?.status, "unavailable", JSON.stringify(dropped.lineage));
  assert.ok((refused.reason ?? "").includes("certified_blobs"), refused.reason);
  assert.deepEqual(collapsed(dropped), []);
});

void test("a branch that moves mid-run never changes the commits the pack and the carry read (C18)", (t) => {
  const { root, cwd, write, commit, stateDb } = repository(t);
  write("README.md", "# r\n");
  const base = commit("base");
  write("src/a.ts", "reviewed\n");
  const donor = commit("donor");
  certify(stateDb, [cwd, base, donor], "5", ["src/a.ts"]);
  write("src/a.ts", "unreviewed\n");
  const head = commit("head");
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const update = `'${real}' -c core.logAllRefUpdates=false --git-dir='${join(cwd, ".git")}' update-ref refs/heads/deadbee`;
  const move = (to: string) => assert.equal(spawnSync("sh", ["-c", `${update} ${to}`]).status, 0);
  // "deadbee" is a valid --head (hexadecimal) and a branch name: refs win over object prefixes.
  move(head);
  const range = hermeticRange(base, "deadbee", { cwd, env: process.env });
  move(donor);
  assert.ok(range.patch().includes("+unreviewed"), "the patch read the moved branch");
  assert.equal(range.trees().head, head);
  // cat-file answers "NAME missing" and stops a name at NUL: "<head> commit fake^{commit} missing"
  // must not read as the commit <head>, nor "HEAD\0bad" as HEAD.
  const message = "a revision name cannot contain whitespace or NUL";
  for (const name of ["no commit here", `${head} commit fake`, "HEAD\0bad", "dead\nbee"])
    assert.throws(() => hermeticRange(base, name, { cwd, env: process.env }), { message });
  assert.throws(() => hermeticRange(base, "f".repeat(40), { cwd, env: process.env }), {
    message: `${"f".repeat(40)} names no commit in this repository`,
  });
  // End to end: a git shim moves the branch to the donor right after review-pack reads the patch.
  move(head);
  const shim = join(root, "shim");
  mkdirSync(shim);
  const moved = join(root, "moved");
  const once = `[ -e '${moved}' ] || { : > '${moved}'; ${update} ${donor}; }`;
  const script = `#!/bin/sh\n'${real}' "$@"\nstatus=$?\ncase " $* " in *" --src-prefix=a/ "*) ${once} ;; esac\nexit $status\n`;
  writeFileSync(join(shim, "git"), script);
  chmodSync(join(shim, "git"), 0o755);
  const shimmed = `PATH=${shim}:${process.env.PATH ?? ""}`;
  const { json } = pack(cwd, stateDb, "5", base, "deadbee", shimmed);
  assert.ok(existsSync(moved), "the shim never moved the branch");
  assert.deepEqual(json.lineage?.carry, { status: "checked", certified: [], leftOut: [] });
  assert.deepEqual(collapsed(json), []);
  assert.deepEqual(
    json.pack?.sections.production.map(({ path }) => path),
    ["src/a.ts"],
  );
});
