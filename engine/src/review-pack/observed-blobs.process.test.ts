// The TS half of collapse_certified_blobs (#617 B3c-2, #1329 audit P2-1): which changed paths are
// blobs at the pinned head, present locally, and with what compute_deps_fingerprint. Differential
// against orch_review_lineage.py on the same repositories (cases C1-C16 of the B3c inventory).
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { hermeticRange } from "./hermetic-git.ts";
import { observeBlobs } from "./observed-blobs.ts";

const scripts = fileURLToPath(
  new URL("../../../skills/agent-orchestration/scripts", import.meta.url),
);
const root = mkdtempSync(join(tmpdir(), "ao-observed-blobs-"));
after(() => rmSync(root, { recursive: true, force: true }));
const env: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !entry[0].startsWith("GIT_") && !entry[0].startsWith("AO_"),
    ),
  ),
  HOME: join(root, "home"),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
// Python's oracle: the Git half of collapse_certified_blobs, path by path.
const oracle = String.raw`
import json, subprocess, sys
sys.path.insert(0, sys.argv[1])
import orch_review_lineage as lineage
repo, head, base, paths = sys.argv[2], sys.argv[3], sys.argv[4], json.loads(sys.argv[5])
pinned = subprocess.run(["git", "rev-parse", "--verify", head + "^{commit}"], cwd=repo,
                        capture_output=True, text=True, check=True).stdout.strip()
blobs = lineage._head_blob_map(repo, pinned)
found = {p: blobs[p] for p in paths if lineage._is_safe_relative_path(p) and p in blobs}
verified = lineage._verify_blob_oids(repo, set(found.values()))
out = {}
for path, sha in found.items():
    if sha not in verified:
        continue
    try:
        out[path] = [sha, lineage.compute_deps_fingerprint(repo, pinned, path, base=base)]
    except ValueError:
        pass
print(json.dumps(out))
`;

function repository(name: string, format = "sha1") {
  const cwd = join(root, name);
  mkdirSync(cwd, { recursive: true });
  const git = (args: readonly string[], input?: Uint8Array) => {
    const config = ["user.name=T", "user.email=t@example.com", "commit.gpgSign=false"];
    const result = spawnSync("git", [...config.flatMap((pair) => ["-c", pair]), ...args], {
      cwd,
      env,
      ...(input === undefined ? {} : { input }),
    });
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString().trim();
  };
  const write = (path: string | Buffer, contents: string) => {
    const full = Buffer.concat([Buffer.from(`${cwd}/`), Buffer.from(path)]);
    mkdirSync(dirname(full.toString()), { recursive: true });
    writeFileSync(full, contents);
  };
  const commit = (message: string) => {
    git(["add", "-A"]);
    git(["commit", "-q", "--allow-empty", "-m", message]);
    return git(["rev-parse", "HEAD"]);
  };
  git(["init", "-q", `--object-format=${format}`]);
  return { cwd, git, write, commit };
}

function python(cwd: string, head: string, base: string, paths: readonly string[]) {
  const args = ["-I", "-c", oracle, scripts, cwd, head, base, JSON.stringify(paths)];
  const result = spawnSync("python3", args, { cwd, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as Record<string, [string, string]>;
}

function observed(cwd: string, base: string, head: string, paths: readonly string[]) {
  const blobs = observeBlobs(hermeticRange(base, head, { cwd, env }), paths);
  return Object.fromEntries(blobs.map((blob) => [blob.path, [blob.blobSha, blob.depsFingerprint]]));
}

// Sibling names whose JSON encoding Python and TypeScript must agree on byte for byte.
const odd = [
  'quote".py',
  "tab\tname.py",
  "new\nline.py",
  "ctl\u0001.py",
  "sep\u2028.py",
  "emoji\u{1f600}.py",
  "__proto__",
  "constructor",
  "colon:name.py",
  "back\\slash.py",
  "é.py",
  // A leading U+FEFF is part of the name: a BOM-stripping decode would read "bom.py" (F1).
  "\uFEFFbom.py",
];

void test("the collector observes what collapse_certified_blobs and compute_deps_fingerprint do (C1-C12, C14)", () => {
  const { cwd, git, write, commit } = repository("sha1");
  write("top.py", "TOP = 1\n");
  write("pkg/target.py", "VALUE = 1\n");
  write("pkg/a.py", "A = 1\n");
  write("pkg/sub/helper.py", "H = 1\n");
  write("swap", "a file at the merge base\n");
  write("keep/x.py", "K = 1\n");
  write("bad/ok.py", "OK = 1\n");
  const merge = commit("merge base");
  // The base branch moves on after the merge base; only the merge base may feed fingerprints.
  write("pkg/a.py", "A = 2\n");
  const base = commit("base branch");
  git(["checkout", "-q", "--detach", merge]);
  write("top.py", "TOP = 2\n");
  write("pkg/target.py", "VALUE = 2\n");
  for (const [index, name] of odd.entries()) write(`pkg/${name}`, `N = ${index}\n`);
  symlinkSync("target.py", join(cwd, "pkg", "link"));
  rmSync(join(cwd, "keep"), { recursive: true });
  write("newdir/x.py", "NEW = 1\n");
  rmSync(join(cwd, "swap"));
  write("swap/x.py", "SWAP = 1\n");
  write("bad/ok.py", "OK = 2\n");
  write(Buffer.concat([Buffer.from("bad/"), Buffer.from([0xff]), Buffer.from(".py")]), "X\n");
  write("gone/x.py", "a blob that only this commit has\n");
  write("\uFEFFtop/x.py", "BOM = 1\n");
  git(["add", "-A"]);
  git(["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},pkg/vendor`]);
  git(["update-index", "--add", "--cacheinfo", `160000,${"2".repeat(40)},lib/sub`]);
  // Not commit(): its `git add -A` would drop the gitlinks, which have no work-tree directory.
  git(["commit", "-q", "-m", "head"]);
  const head = git(["rev-parse", "HEAD"]);
  assert.ok(git(["ls-tree", head, "pkg/vendor"]).startsWith("160000 commit "));
  const paths = [
    "top.py",
    "pkg/target.py",
    "pkg/link",
    ...odd.filter((name) => !name.includes("\\")).map((name) => `pkg/${name}`),
    "pkg/a.py",
    "pkg/vendor",
    "lib/sub",
    "keep/x.py",
    "newdir/x.py",
    "swap/x.py",
    "bad/ok.py",
    "gone/x.py",
    "\uFEFFtop/x.py",
    "nowhere/none.py",
  ];
  const expected = python(cwd, head, merge, paths);
  const seen = Object.keys(expected);
  const bom = ["pkg/\uFEFFbom.py", "\uFEFFtop/x.py"];
  for (const path of [
    "top.py",
    "pkg/target.py",
    "pkg/link",
    "pkg/__proto__",
    "newdir/x.py",
    ...bom,
  ])
    assert.ok(seen.includes(path), `${path} not observed by Python: ${seen.join(", ")}`);
  for (const path of ["pkg/vendor", "lib/sub", "keep/x.py", "swap/x.py", "bad/ok.py"])
    assert.ok(!seen.includes(path), `${path} observed by Python`);
  assert.deepEqual(observed(cwd, base, head, paths), expected);
  // C10: a blob that is missing locally is never observed, and nothing is fetched.
  const gone = git(["rev-parse", `${head}:gone/x.py`]);
  rmSync(join(cwd, ".git", "objects", gone.slice(0, 2), gone.slice(2)));
  const missing = python(cwd, head, merge, paths);
  assert.equal("gone/x.py" in missing, false);
  assert.deepEqual(observed(cwd, base, head, paths), missing);
});

void test("a directory with two entries of one name is never observed (C13)", () => {
  const { cwd, git, write, commit } = repository("duplicates");
  write("dup/t.py", "T = 1\n");
  const base = commit("base");
  const blob = (text: string) => git(["hash-object", "-w", "--stdin"], Buffer.from(text));
  const entry = (name: string, oid: string, mode = "100644") =>
    Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(oid, "hex")]);
  const tree = (...entries: Buffer[]) =>
    git(["hash-object", "-t", "tree", "-w", "--literally", "--stdin"], Buffer.concat(entries));
  const dup = tree(
    entry("dup.py", blob("ONE = 1\n")),
    entry("dup.py", blob("TWO = 2\n")),
    entry("t.py", blob("T = 2\n")),
  );
  const head = git(["commit-tree", tree(entry("dup", dup, "40000")), "-p", base, "-m", "dup"]);
  assert.deepEqual(observed(cwd, base, head, ["dup/t.py"]), {});
  // Two trees named dup at the top, with different files: a path under either is ambiguous.
  const one = tree(entry("t.py", blob("T = 3\n")));
  const two = tree(entry("u.py", blob("U = 1\n")));
  const top = tree(entry("dup", one, "40000"), entry("dup", two, "40000"));
  const nested = git(["commit-tree", top, "-p", base, "-m", "dup twice"]);
  assert.deepEqual(observed(cwd, base, nested, ["dup/t.py", "dup/u.py"]), {});
});

void test("a SHA-256 repository is observed with 64-hex object ids (C16)", () => {
  const { cwd, write, commit } = repository("sha256", "sha256");
  write("pkg/target.py", "VALUE = 1\n");
  write("pkg/a.py", "A = 1\n");
  const base = commit("base");
  write("pkg/target.py", "VALUE = 2\n");
  write("pkg/sub/b.py", "B = 1\n");
  const head = commit("head");
  const paths = ["pkg/target.py", "pkg/sub/b.py"];
  const expected = python(cwd, head, base, paths);
  assert.deepEqual(Object.keys(expected).sort(), [...paths].sort());
  assert.equal(expected["pkg/target.py"]?.[0]?.length, 64);
  assert.deepEqual(observed(cwd, base, head, paths), expected);
});

void test("a tree listing over its byte cap is refused before it is parsed", () => {
  const { cwd, git, write, commit } = repository("cap");
  write("pkg/a.py", "A = 1\n");
  const base = commit("base");
  write("pkg/a.py", "A = 2\n");
  write("pkg/b.py", "B = 1\n");
  const head = commit("head");
  const listing = (tree: string) => git(["ls-tree", "-r", "-t", "-z", "--full-tree", tree]);
  const cap = Buffer.byteLength(listing(head));
  assert.ok(cap > Buffer.byteLength(listing(base)));
  const observe = (bytes: number) =>
    observeBlobs(hermeticRange(base, head, { cwd, env }, bytes), ["pkg/a.py"]);
  assert.equal(observe(cap).length, 1);
  const over = `git ls-tree of ${head} lists ${cap} bytes, more than the ${cap - 1}-byte cap`;
  assert.throws(() => observe(cap - 1), { message: over });
});
