// The one way review-pack runs git for a decision (#1500): the residue check, the sieve patch,
// numstat, the tree listings for certified blobs and the calls they need all go through `command`. Repository config, attribute files,
// replace objects, grafts and the caller's environment cannot change what they read; the knob
// matrix in hermetic-git.process.test.ts covers every key, variable and file git consults.
// Base and head resolve to commit ids once, before merge-base, so a ref that moves mid-run
// changes nothing that any later call reads.
// `checkoutGit` is the second context, for checkout facts (#617): it keeps the caller's config as
// Python's `core._git` does and pins only what could fetch, lock, run a program or swap objects.
import { Buffer } from "node:buffer";
import { isAbsolute, resolve } from "node:path";
import process from "node:process";

import { runGit, spawnExec, type GitResult } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";

/** Where git runs; tests pass hostile environments. */
export type GitContext = {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
};
/** The pinned head, the merge base's root tree, and `ls-tree -r -t -z` of the head and the base. */
type RangeTrees = {
  readonly head: string;
  readonly baseRoot: string;
  readonly headTree: Uint8Array;
  readonly baseTree: Uint8Array;
};
export type HermeticRange = {
  readonly patch: () => string;
  readonly numstat: () => Uint8Array;
  readonly trees: () => RangeTrees;
  /** The given object ids that are blobs in the local object store; nothing is fetched. */
  readonly blobsPresent: (oids: readonly string[]) => Set<string>;
};

/** Caller variables kept: which repository and which git; the rest of the environment is dropped. */
const KEEP = ["PATH", "GIT_DIR", "GIT_WORK_TREE", "GIT_CEILING_DIRECTORIES"] as const;
/** No system or global config and attributes, replace objects, grafts, lazy fetches or locks. */
const FIXED_ENV = {
  // Not a directory: `~/` in include paths expands, and nothing is read, created or cleaned up.
  HOME: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: "/dev/null",
  GIT_NO_LAZY_FETCH: "1",
  // No transport at all: Git before 2.45 ignores GIT_NO_LAZY_FETCH and would fetch and write.
  GIT_ALLOW_PROTOCOL: "",
  GIT_OPTIONAL_LOCKS: "0",
  // No index: `--attr-source` and check-attr would read a repository's index (open("") is ENOENT).
  GIT_INDEX_FILE: "",
};
/** Repository config that tree-to-tree diffs still read, pinned to Git's defaults (`-c` wins). */
const OVERRIDES = [
  "core.attributesFile=/dev/null",
  "core.bigFileThreshold=512m",
  "core.quotePath=true",
  "core.abbrev=auto",
  "core.commitGraph=false",
  // Reading even an empty index runs the fsmonitor hook; no other key starts a program.
  "core.fsmonitor=false",
  "diff.default.binary=auto",
  "advice.graftFileDeprecated=false",
];
const PREFIX = ["--no-pager", "--no-replace-objects", ...OVERRIDES.flatMap((key) => ["-c", key])];
const DIFF = ["diff-tree", "-r", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative"];
const LINES = ["--ignore-submodules=none", "--diff-algorithm=myers", "--indent-heuristic"];
const PATCH = ["-p", "-M", "-l1000", "-U3", "--inter-hunk-context=0", "--submodule=short"];
const PREFIXES = ["--src-prefix=a/", "--dst-prefix=b/"];
const EMPTY_TREE = {
  sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};
const version = pythonRegex(String.raw`(\d+)\.(\d+)\S*`);
/** Bytes one tree listing may hold (about 600k entries). core's spawn adapter buffers all of git's
 * output, so this bounds the parse and its maps, not the capture. */
const LISTING_CAP_BYTES = 64 * 1024 * 1024;
// cat-file answers "NAME missing" (split on spaces) and stops a name at NUL.
const unreadable = pythonRegex(String.raw`[\s\x00]`);
const objectId = pythonRegex(String.raw`^(?:[0-9a-f]{40}|[0-9a-f]{64})\Z`);

/** The argv and environment of every decision-feeding git call. */
function command(args: readonly string[], context: GitContext) {
  const env: Record<string, string> = { ...FIXED_ENV };
  for (const name of KEEP) {
    const value = context.env[name];
    // Absolute, so `-C <cdup>` cannot move a relative GIT_DIR or GIT_WORK_TREE.
    if (value !== undefined)
      env[name] =
        name === "GIT_DIR" || name === "GIT_WORK_TREE" ? resolve(context.cwd, value) : value;
  }
  return { args: [...PREFIX, ...args], cwd: context.cwd, env, keepEnv: Object.keys(env) };
}

function git(
  context: GitContext,
  args: readonly string[],
  input: Uint8Array = new Uint8Array(),
  silent = "no output",
): GitResult {
  const { args: argv, ...options } = command(args, context);
  const result = runGit(spawnExec, argv, { ...options, input });
  if (result.code !== 0)
    throw new Error(`git ${args.join(" ")} failed: ${result.text.trim() || silent}`);
  return result;
}

/** The full commit id of each revision, read in one call (names on stdin: no option syntax). */
function commits(context: GitContext, revisions: readonly string[]): string[] {
  if (revisions.some((revision) => unreadable.test(revision)))
    throw new Error("a revision name cannot contain whitespace or NUL");
  const query = Buffer.from(revisions.map((revision) => `${revision}^{commit}\n`).join(""));
  const lines = git(context, ["cat-file", "--batch-check"], query).stdout.split("\n");
  return revisions.map((revision, at) => {
    const [oid = "", type] = (lines[at] ?? "").split(" ");
    if (type !== "commit" || !objectId.test(oid))
      throw new Error(`${revision} names no commit in this repository`);
    return oid;
  });
}

/** The decision-feeding git calls for BASE...HEAD; throws (exit 2) on any residue. `listingCap`
 * is the most bytes `trees()` accepts per listing; it throws on a larger one. */
export function hermeticRange(
  base: string,
  head: string,
  context: GitContext = { cwd: process.cwd(), env: process.env },
  listingCap = LISTING_CAP_BYTES,
): HermeticRange {
  const [found = "", major = "0", minor = "0"] =
    version.exec(git(context, ["version"]).stdout) ?? [];
  // Git 2.41 added the global `--attr-source`.
  if (Number(major) * 1000 + Number(minor) < 2041)
    throw new Error(
      `review-pack --base/--head needs git >= 2.41 (found ${found}); upgrade git or pass --diff FILE`,
    );
  // check-attr reads paths from its working directory; outside the work tree they start at the top.
  // Before any stdin call: config git rejects fails here with git's message, not a write's EPIPE.
  const cdup = git(context, ["rev-parse", "--show-cdup"]).stdout.trim();
  const [from = "", to = ""] = commits(context, [base, head]);
  const merge = git(context, ["merge-base", from, to], undefined, "no merge base").stdout.trim();
  const attrs = `--attr-source=${EMPTY_TREE[merge.length === 64 ? "sha256" : "sha1"]}`;
  const names = [attrs, ...DIFF, "-z", "--name-only", "--no-renames", "--ignore-submodules=none"];
  const changed = git(context, [...names, merge, to]).stdoutBytes;
  const top = cdup === "" || isAbsolute(cdup) ? [] : ["-C", cdup];
  const check = [...top, attrs, "check-attr", "-z", "--stdin", "--all"];
  const fields = git(context, check, changed).stdout.split("\0");
  // Only $GIT_DIR/info/attributes is left; any diff tuple (even "unspecified") can change the diff.
  for (let at = 0; at + 2 < fields.length; at += 3)
    if (fields[at + 1] === "diff")
      throw new Error(`$GIT_DIR/info/attributes sets diff for ${fields[at]}`);
  const diff = (extra: readonly string[]) =>
    git(context, [attrs, ...DIFF, ...LINES, ...extra, merge, to]).stdoutBytes;
  return {
    patch: () => {
      const bytes = diff([...PATCH, ...PREFIXES]);
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
    },
    numstat: () => diff(["-z", "--numstat", "--no-renames"]),
    trees: () => {
      const baseRoot = git(context, ["rev-parse", `${merge}^{tree}`]).stdout.trim();
      // Whole trees from the top whatever the working directory; tree-ishes, no pathspecs.
      const list = (tree: string) => {
        const bytes = git(context, ["ls-tree", "-r", "-t", "-z", "--full-tree", tree]).stdoutBytes;
        if (bytes.length <= listingCap) return bytes;
        const size = `${bytes.length} bytes, more than the ${listingCap}-byte cap`;
        throw new Error(`git ls-tree of ${tree} lists ${size}`);
      };
      return { head: to, baseRoot, headTree: list(to), baseTree: list(merge) };
    },
    blobsPresent: (oids) => {
      if (oids.length === 0) return new Set();
      const query = Buffer.from(oids.map((oid) => `${oid}\n`).join(""));
      const lines = git(context, ["cat-file", "--batch-check"], query).stdout.split("\n");
      const columns = lines.map((line) => line.split(" "));
      return new Set(columns.filter((column) => column[1] === "blob").map(([oid = ""]) => oid));
    },
  };
}

/** Pinned for checkout reads: no lazy fetches, transports or optional locks (index refreshes). */
const CHECKOUT_ENV = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0" };
/** No replace objects, fsmonitor program or hooks; `-c` outranks every config file and GIT_CONFIG_*. */
const CHECKOUT_PREFIX = [
  "--no-replace-objects",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
];

/**
 * A git for checkout facts (land-check, gate target). The caller's whole environment and config
 * apply as in Python's `core._git` (`url.*.insteadOf`, `safe.directory`, includes, GIT_DIR);
 * `remaining` is the deadline in milliseconds (0 or less is code 124). Never throws.
 */
export function checkoutGit(
  context: GitContext = { cwd: process.cwd(), env: process.env },
  remaining: () => number = () => Number.POSITIVE_INFINITY,
): (args: readonly string[]) => GitResult {
  const env = { ...context.env, ...CHECKOUT_ENV };
  const options = { cwd: context.cwd, env, keepEnv: Object.keys(env) };
  return (args) =>
    runGit(spawnExec, [...CHECKOUT_PREFIX, ...args], { ...options, timeoutMs: remaining() });
}
