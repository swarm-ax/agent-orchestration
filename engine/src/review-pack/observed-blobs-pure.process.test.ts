// Pure TypeScript parity tests for observeBlobs and collapseCertifiedBlobs over temp git repos
// (no Python invoked at runtime). Mirrors the vectors of orch_review_lineage.py C1-C12, C14, C16,
// and tests/test_slice3b2_lineage_ratchet.py.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import {
  collapseCertifiedBlobs,
  computeDepsFingerprint,
  lineageAccess,
  openStateStore,
  recordCertifiedBlob,
  recordInferredLineage,
  resolveLineageStart,
} from "../state-store/entry.ts";
import { hermeticRange } from "./hermetic-git.ts";
import { observeBlobs } from "./observed-blobs.ts";

const root = mkdtempSync(join(tmpdir(), "ao-observed-blobs-pure-"));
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

function observed(cwd: string, base: string, head: string, paths: readonly string[]) {
  const blobs = observeBlobs(hermeticRange(base, head, { cwd, env }), paths);
  return Object.fromEntries(blobs.map((blob) => [blob.path, [blob.blobSha, blob.depsFingerprint]]));
}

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
  "\u00e9.py",
  "\uFEFFbom.py",
];

void test("observeBlobs enforces C1-C12, C14 rules without Python at runtime", () => {
  const { cwd, git, write, commit } = repository("sha1-parity");
  write("top.py", "TOP = 1\n");
  write("pkg/target.py", "VALUE = 1\n");
  write("pkg/a.py", "A = 1\n");
  write("pkg/sub/helper.py", "H = 1\n");
  write("swap", "a file at the merge base\n");
  write("keep/x.py", "K = 1\n");
  write("bad/ok.py", "OK = 1\n");
  const merge = commit("merge base");

  // Move base branch after merge base: only merge base feeds deps fingerprints.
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
  git(["commit", "-q", "-m", "head"]);
  const head = git(["rev-parse", "HEAD"]);

  const unsafe = [
    "",
    "/etc/passwd",
    "../pkg/target.py",
    "pkg/../target.py",
    "C:/foo.py",
    "pkg\\a.py",
    "pkg/back\\slash.py",
    "a\0b",
    "./pkg/target.py",
    "pkg//target.py",
  ];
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
    ...unsafe,
  ];
  const seen = observed(cwd, base, head, paths);
  for (const path of [
    "top.py",
    "pkg/target.py",
    "pkg/link",
    "pkg/__proto__",
    "pkg/\uFEFFbom.py",
    "newdir/x.py",
    "\uFEFFtop/x.py",
  ]) {
    assert.ok(path in seen, `${path} should be observed`);
  }
  for (const path of [
    "pkg/vendor",
    "lib/sub",
    "keep/x.py",
    "swap/x.py",
    "bad/ok.py",
    "nowhere/none.py",
    ...unsafe,
  ]) {
    assert.equal(path in seen, false, `${path} must not be observed`);
  }

  // Golden merge-base fingerprints match Python verbatim (kills base-vs-merge and __proto__ mutants).
  assert.equal(
    seen["top.py"]?.[1],
    "8d68db91df331e5ca4dff8eabfbed03eb14901c5b603aab6f76a3d82859ff84a",
  );
  assert.equal(
    seen["pkg/target.py"]?.[1],
    "4eda9166d494a56992fe6956e837fbbc55aea94790f973e11a31e4462455f657",
  );

  // Absent-base-tree golden fingerprints match Python verbatim.
  assert.equal(
    seen["newdir/x.py"]?.[1],
    "ea5d58434136812a79a91635cf0604e6ea0c5e25705d9ce359b86e8011fffac4",
  );
  assert.equal(
    seen["\uFEFFtop/x.py"]?.[1],
    "29e3180a8d1ba3f3bd6d5de54a05d4e69009057a2c1eee2898f1409c37ccc9d3",
  );

  // Target self-edit does not change its own fingerprint.
  write("pkg/target.py", "VALUE = 999\n");
  const headTarget = commit("edit target only");
  const afterTarget = observed(cwd, base, headTarget, ["pkg/target.py"]);
  assert.equal(afterTarget["pkg/target.py"]?.[1], seen["pkg/target.py"][1]);

  // Missing local blob object is never observed (C10).
  const gone = git(["rev-parse", `${head}:gone/x.py`]);
  rmSync(join(cwd, ".git", "objects", gone.slice(0, 2), gone.slice(2)));
  assert.equal("gone/x.py" in observed(cwd, base, head, ["gone/x.py"]), false);
});

void test("observeBlobs and collapseCertifiedBlobs handle subdir invalidation, literal colon, and SHA-256", (t) => {
  const { cwd, write, commit } = repository("collapse-pure");
  write("pkg/target.py", "VALUE = 1\n");
  write("pkg/sub/helper.py", "H = 1\n");
  write(":notes.py", "X = 1\n");
  const base = commit("base");
  const initial = observeBlobs(hermeticRange(base, base, { cwd, env }), [
    "pkg/target.py",
    ":notes.py",
  ]);
  assert.equal(initial.length, 2);

  const store = openStateStore(join(root, "collapse-state.sqlite"), { nowMs: 10 });
  t.after(() => store.close());
  for (const blob of initial) {
    recordCertifiedBlob(store, {
      repo: "owner/repo",
      prRef: "pr:1",
      path: blob.path,
      blobSha: blob.blobSha,
      depsFingerprint: blob.depsFingerprint,
      verifiedHeadSha: base,
      createdAtMs: 100,
    });
  }
  recordInferredLineage(store, {
    repo: "owner/repo",
    prRef: "pr:1",
    prodFiles: ["pkg/target.py", ":notes.py"],
    prodLoc: 10,
    linkedIssues: [],
    closedHeadSha: base,
    nowMs: 100,
  });

  // Before subdir edit: both carry.
  const access = lineageAccess(store, {});
  const start = resolveLineageStart(access, {
    repo: "owner/repo",
    prRef: "pr:2",
    prodFiles: ["pkg/target.py", ":notes.py"],
    prodLoc: 10,
    linkedIssues: [],
  });
  const before = collapseCertifiedBlobs(access, {
    repo: "owner/repo",
    prRef: "pr:2",
    start,
    paths: ["pkg/target.py", ":notes.py"],
    observed: initial,
  });
  assert.deepEqual([before.certified, before.uncertified], [["pkg/target.py", ":notes.py"], []]);

  // After subdir edit: pkg/sub tree OID changes, invalidating pkg/target.py (direct sibling)
  // and :notes.py (whose sibling tree is pkg/).
  write("pkg/sub/helper.py", "H = 2\n");
  const headSub = commit("edit subdir");
  const afterObs = observeBlobs(hermeticRange(base, headSub, { cwd, env }), [
    "pkg/target.py",
    ":notes.py",
  ]);
  const afterEdit = collapseCertifiedBlobs(access, {
    repo: "owner/repo",
    prRef: "pr:2",
    start,
    paths: ["pkg/target.py", ":notes.py"],
    observed: afterObs,
  });
  assert.deepEqual(
    [afterEdit.certified, afterEdit.uncertified],
    [[], ["pkg/target.py", ":notes.py"]],
  );

  // SHA-256 repository produces 64-hex object ids matching computeDepsFingerprint (C16).
  const sha = repository("sha256-pure", "sha256");
  sha.write("pkg/target.py", "VALUE = 1\n");
  sha.write("pkg/a.py", "A = 1\n");
  const shaBase = sha.commit("base");
  sha.write("pkg/target.py", "VALUE = 2\n");
  sha.write("pkg/sub/b.py", "B = 1\n");
  const shaHead = sha.commit("head");
  const shaSeen = observed(sha.cwd, shaBase, shaHead, ["pkg/target.py", "pkg/sub/b.py"]);
  const shaTarget = shaSeen["pkg/target.py"];
  assert.equal(shaTarget?.[0]?.length, 64);
  assert.equal(
    shaTarget[1],
    computeDepsFingerprint(
      "pkg/target.py",
      {
        "a.py": sha.git(["rev-parse", `${shaHead}:pkg/a.py`]),
        sub: sha.git(["rev-parse", `${shaHead}:pkg/sub`]),
      },
      sha.git(["rev-parse", `${shaBase}:pkg`]),
    ),
  );
});
