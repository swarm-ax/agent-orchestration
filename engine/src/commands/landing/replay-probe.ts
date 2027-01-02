// Pre-lock only. A probe can send an ambiguous range to Python, never authorize landing.
// The evidence pass still uses Git's actual merge and remerge diff.
import * as rev from "../review/entry.ts";
import { defer } from "./complex-ref.ts";
import { gitCmd } from "./version-observation.ts";
export { gitCmd };
import { matchesUnionBlob } from "./version-union-conflict.ts";

type Range = { base: string; head: string };

function changes(git: rev.Git, from: string, to: string) {
  const result = git([
    "diff-tree",
    "-r",
    "--no-commit-id",
    "--no-renames",
    "--raw",
    "--no-abbrev",
    "--ignore-submodules=none",
    "-z",
    from,
    to,
    "--",
  ]);
  if (result.code !== 0 || result.stdout.includes("\uFFFD") || result.stdout.includes("\r"))
    return undefined;
  const fields = result.stdout.split("\0");
  if (fields.pop() !== "" || fields.length % 2) return undefined;
  const paths = new Map<string, string>();
  for (let i = 0; i < fields.length; i += 2) {
    const path = fields[i + 1] ?? "";
    if (!path) return undefined;
    paths.set(path, fields[i] ?? "");
  }
  return paths;
}

// --stdout keeps the overlap probe read-only even when the inputs are object IDs.
function overlap(
  git: rev.Git,
  left: string,
  right: string,
  target: string,
  allowUnionConflict: boolean,
): boolean | "conflict" | undefined {
  const [, , base, ours, status] = left.split(" ");
  const theirs = right.split(" ")[3];
  if (base === undefined || ours === undefined || theirs === undefined || ours === theirs)
    return undefined;
  if (status === "A" && right.endsWith(" A")) return allowUnionConflict ? false : "conflict";
  if (status !== "M" || !right.endsWith(" M")) return undefined;
  const result = git(["merge-file", "--object-id", "--stdout", ours, base, theirs]);
  if (result.code === 255 && result.stderr.includes("Cannot merge binary files"))
    return allowUnionConflict ? false : "conflict";
  // A candidate still needs the full merge-tree proof before it can pass.
  if (result.code > 0 && result.code <= 127)
    return !allowUnionConflict || matchesUnionBlob(git, [base, ours, theirs, target])
      ? "conflict"
      : false;
  if (result.code !== 0) return undefined;
  const blob = git(["cat-file", "blob", target]);
  if (blob.code !== 0) return undefined;
  const bytes = blob.stdoutBytes;
  return (
    bytes.length === result.stdoutBytes.length &&
    bytes.every((byte, i) => byte === result.stdoutBytes[i])
  );
}

function checkMergeAttributes(git: rev.Git, old: Range, next: Range, path: string) {
  // merge-file ignores merge drivers. An unknown result here must not trigger a writing replay.
  for (const source of ["", next.base, old.head, next.head]) {
    const flags = source === "" ? [] : ["--source=" + source];
    const attr = git(["check-attr", ...flags, "-z", "merge", "--", path]);
    const prefix = path + "\0merge\0";
    // An explicit text driver can be overridden in Git config.
    if (attr.code === 0 && attr.stdout === prefix + "text\0") {
      const driver = git(["config", "--get", "merge.text.driver"]);
      if (driver.code === 1 && driver.stderr === "") continue;
    }
    if (
      attr.code !== 0 ||
      (attr.stdout !== prefix + "unspecified\0" && attr.stdout !== prefix + "set\0")
    )
      return defer("non-default merge attribute");
  }
}

const SAFE_FLAGS = "-c core.fsmonitor=false -c core.hooksPath=/dev/null".split(" ");
const ISO_FLAGS = [...SAFE_FLAGS, "--no-lazy-fetch"];
const PROMISOR_RE = String.raw`^(extensions\.partialclone|remote\..*\.(promisor|partialclonefilter))$`;

function isolateProbeGit(git: rev.Git): rev.Git {
  let noLazy = true;
  return (args, input) => {
    const res = git([...(noLazy ? ISO_FLAGS : SAFE_FLAGS), ...args], input);
    if (!noLazy || res.code !== 129 || !res.stderr.includes("no-lazy-fetch")) return res;
    if (git([...SAFE_FLAGS, "config", "--get-regexp", PROMISOR_RE]).code !== 1)
      return defer("cap replay requires lazy fetch");
    noLazy = false;
    return git([...SAFE_FLAGS, ...args], input);
  };
}

// Disjoint additions and modifications of regular files need no content merge or rename detection.
// Compare the complete raw patch (including both object IDs and modes) on the new base.
export function probeReplay(
  rawGit: rev.Git,
  old: Range,
  next: Range,
  options: { allowUnionConflict?: boolean; proveChange?: boolean } = {},
): boolean | "changed" | "conflict" | undefined {
  const git = isolateProbeGit(rawGit);
  const upstream = changes(git, old.base, next.base);
  const patch = changes(git, old.base, old.head);
  if (!upstream || !patch) return undefined;
  for (const change of [...upstream.values(), ...patch.values()])
    if (!change.startsWith(":000000 100644 ") && !change.startsWith(":100644 100644 "))
      return undefined;
  const actual = changes(git, next.base, next.head);
  if (!actual) return undefined;
  // With no file changed on both sides, Git merges no content: no driver, attribute, algorithm or
  // rename setting can keep the patch. Any other difference is only a guess at what ORT does.
  const disjoint = ![...patch.keys()].some((path) => upstream.has(path));
  const different = options.proveChange === true && disjoint ? "changed" : false;
  for (const path of patch.keys()) {
    const left = upstream.get(path);
    const right = patch.get(path) ?? "";
    if (left === undefined) {
      if (actual.get(path) !== right) return different;
    } else {
      checkMergeAttributes(git, old, next, path);
      const same = overlap(
        git,
        left,
        right,
        next.head + ":" + path,
        options.allowUnionConflict === true,
      );
      if (same !== true) return same;
      if (actual.get(path)?.startsWith(":100644 100644 ") !== true) return undefined;
    }
  }
  if (actual.size !== patch.size) return different;
  return true;
}

type Git = rev.Git;
const ancestor = (git: Git, a: string, b: string) =>
  git(["merge-base", "--is-ancestor", a, b]).code === 0;
// ORT can keep what the probe calls changed (Myers merge-file, add/add under renormalize). Every
// path that both sides changed reads its merge attribute first: note that the probe met one.
function probeContent(git: Git, old: Range, next: Range) {
  const seen = { shared: false };
  const same = probeReplay(
    (args, input) => {
      seen.shared ||= gitCmd(args)[0] === "check-attr";
      return git(args, input);
    },
    old,
    next,
  );
  return { same, shared: seen.shared };
}
// `unsure` is the probe's answer when only ORT can decide an overlapping change.
export function preserves(
  git: Git,
  old: Range,
  next: Range,
  probe = true,
  unsure = false,
): boolean {
  if ([old.base, old.head, next.base, next.head].some((s) => rev.reviewCommit(git, s) !== s))
    return false;
  const a = rev.uniqueMergeBase(git, old.base, old.head);
  const b = rev.uniqueMergeBase(git, next.base, next.head);
  if (a === undefined || b === undefined) return false;
  const tree = git(["rev-parse", next.head + "^{tree}"]).text.trim();
  if (!rev.isCommitSha(tree)) return false;
  if (a === b) return git(["rev-parse", old.head + "^{tree}"]).text.trim() === tree;
  if (!ancestor(git, a, b)) return false;
  if (probe) {
    const from = { base: a, head: old.head };
    const { same, shared } = probeContent(git, from, { base: b, head: next.head });
    if (same !== undefined) return same === true || (shared && unsure);
  }
  const args = ["merge-tree", "--write-tree"];
  let replay = git([...args, "--merge-base=" + a, b, old.head]);
  if (replay.code === 129 && rev.uniqueMergeBase(git, b, old.head) === a)
    replay = git([...args, b, old.head]);
  return replay.code === 0 && replay.text.trim() === tree;
}
// The parents and ancestry of an automatic merge, without reading its diff.
export function mergeUpdate(git: Git, old: Range, next: Range): boolean {
  const parents = git(["rev-list", "--parents", "-n", "1", next.head]).text.trim();
  return (
    parents === [next.head, old.head, next.base].join(" ") &&
    ancestor(git, old.base, old.head) &&
    ancestor(git, old.base, next.base)
  );
}
export function automatic(
  git: Git,
  old: Range,
  next: Range,
  probe = true,
  unsure = false,
): boolean {
  if (!mergeUpdate(git, old, next)) return false;
  if (probe && rev.uniqueMergeBase(git, old.head, next.base) === old.base) {
    const { same, shared } = probeContent(git, old, next);
    if (same === false)
      git(["diff", "--no-ext-diff", "--no-textconv", "--binary", next.base, next.head, "--"]);
    if (same !== undefined) return same === true || (shared && unsure);
  }
  const flags =
    "--remerge-diff --no-color --no-ext-diff --no-textconv --no-renames --binary --full-index --src-prefix=a/ --dst-prefix=b/ --unified=3 --submodule=short --ignore-submodules=none";
  const diff = git(["show", ...flags.split(" "), "--format=", next.head, "--"]);
  return diff.code === 0 && !diff.text.trim();
}

/** `dropped_base_merge` (orch_review_range_evidence.py): only a single clean two-parent merge of
 *  the old base may disappear across a rebase. */
export function droppedBaseMerge(
  git: Git,
  base: string,
  oldMerges: ReadonlySet<string>,
  newMerges: ReadonlySet<string>,
): boolean {
  const missing = [...oldMerges].filter((merge) => !newMerges.has(merge));
  const added = [...newMerges].filter((merge) => !oldMerges.has(merge));
  if (missing.length !== 1 || added.length > 0) return false;
  const merge = missing[0] ?? "";
  const parentsRes = git(["rev-list", "--parents", "-n", "1", merge]);
  const pair = parentsRes.text.trim().split(" ").slice(1);
  if (parentsRes.code !== 0 || pair.length !== 2 || pair[1] !== base) return false;
  const anc = git(["merge-base", "--is-ancestor", pair[0] ?? "", base]);
  if (anc.code !== 1) return false;
  const flags =
    "--remerge-diff --no-color --no-ext-diff --no-textconv --no-renames --binary --full-index --src-prefix=a/ --dst-prefix=b/ --unified=3 --submodule=short --ignore-submodules=none";
  const diff = git(["show", ...flags.split(" "), "--format=", merge, "--"]);
  return diff.code === 0 && diff.text.trim() === "";
}
