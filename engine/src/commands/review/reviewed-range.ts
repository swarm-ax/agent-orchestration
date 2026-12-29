// reviewed_range in orch_review_inputs.py and capture in orch_review_candidate.py. Leave git
// operations whose result depends on non-hermetic checkout state (promisor, replace refs,
// fsmonitor, initialized submodules) and --from-report candidate trees to Python.
import { lstatSync } from "node:fs";

import { pyRepr, strip } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { checkoutGit, type GitContext } from "../../review-pack/hermetic-git.ts";
import { norm } from "../../reviewer-selection/entry.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { truthy, type Row } from "./projection.ts";
import { isCommitSha, reviewCommit, type Git } from "./refs.ts";
import { Defer } from "./report-text.ts";
import { promisor, resolveReviewedBase } from "./reviewed-range-base.ts";

const POINTER = pythonRegex(
  String.raw`\A(?:[A-Za-z0-9][A-Za-z0-9._:-]*|https?://[^\s/@?#]+(?:/[^\s?#]*)?)\Z`,
);
const GIT_DIR_CHECK = "use a readable review checkout so its dirty-tree status can be recorded";
const CANDIDATE_ONLY =
  "use a tree SHA only for a full clean review; otherwise commit and rerun review-round with --head COMMIT_SHA";

/** `_review_pointer(value)`: a result label or an http(s) link. */
export const reviewPointer = (value: unknown): value is string =>
  typeof value === "string" && POINTER.test(value);
// git's spellings of a false boolean, as `core.fsmonitor` reads them.
const OFF = new Set(["false", "no", "off", "0", ""]);

const shown = (value: unknown): string => (typeof value === "string" ? pyRepr(value) : "None");
const lower = (value: unknown): string => (typeof value === "string" ? value.toLowerCase() : "");
const defined = (value: unknown): boolean => value !== undefined && value !== null;

/** `review_head`: the head must be a full commit SHA. */
function requireHead(value: unknown): void {
  if (typeof value === "string" && isCommitSha(value.toLowerCase())) return;
  const rejected = typeof value === "string" ? pyRepr(value) : "missing";
  throw new PyValueError(
    `--head ${rejected}: pass --head with the full reviewed commit SHA and rerun review-round`,
  );
}

const LEADING_SPACE = pythonRegex(String.raw`^\s+`);
const URL_START = pythonRegex(String.raw`^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?//`);
const PATH_LIKE = pythonRegex(String.raw`[@?#=/\\]`);
const AUTHORITY_END = pythonRegex(String.raw`[/?#]`);

/** Never echo URL components or derive a suggested label from a possible secret. */
function evidenceError(value: string, position: string): never {
  const reject = (display: string, reason: string, slug = "review-evidence"): never => {
    throw new PyValueError(
      `--evidence${position} ${display}: ${reason}; replace with --evidence ${slug} and rerun review-round`,
    );
  };
  const url = value.replace(LEADING_SPACE, "");
  const prefix = URL_START.exec(url);
  if (prefix) {
    const address = url.slice(prefix[0].length);
    const forbidden = [];
    if (address.split(AUTHORITY_END, 1)[0]?.includes("@") === true) forbidden.push("credentials");
    if (address.split("#", 1)[0]?.includes("?") === true) forbidden.push("a query");
    if (address.includes("#")) forbidden.push("a fragment");
    return reject(
      "URL",
      forbidden.length
        ? "URL contains " + forbidden.join(", ")
        : "expected a well-formed HTTP(S) URL",
    );
  }
  if (PATH_LIKE.test(value))
    return reject(
      "value",
      "looks like a malformed URL or path; pass a well-formed HTTP(S) URL or a result label",
    );
  return reject(
    pyRepr(value),
    "expected an HTTP(S) URL or a result label starting with a letter or digit and using only ASCII letters, digits, . _ : -",
    norm(value) || "review-evidence",
  );
}

/** `review_evidence`: the distinct pointers, or the error the command prints. */
function evidencePointers(evidence: unknown, report: unknown): string[] {
  const given: unknown[] = Array.isArray(evidence) ? evidence : [];
  const pointers: string[] = [];
  for (const [index, value] of given.entries()) {
    if (typeof value !== "string") throw new TypeError("--evidence expects strings");
    if (!reviewPointer(value)) evidenceError(value, given.length > 1 ? ` #${index + 1}` : "");
    if (!pointers.includes(value)) pointers.push(value);
  }
  if (pointers.length === 0 && !truthy(report))
    throw new PyValueError("pass --evidence with a result label or URL, or link the review report");
  return pointers;
}

/**
 * Why the checkout's git may read another status than Python's plain `git status`, which follows
 * replace refs, asks a configured fsmonitor; the checkout's does neither.
 */
function unlikePython(git: Git): string | undefined {
  const replaced = git(["replace", "-l"]);
  if (replaced.code !== 0 || strip(replaced.stdout) !== "") return "replace refs";
  const monitors = git(["config", "--get-all", "core.fsmonitor"]).stdout.split("\n");
  if (monitors.some((value) => !OFF.has(value.trim().toLowerCase()))) return "an fsmonitor";
  return undefined;
}

const UTF8_PATH = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// A mapped or unmapped gitlink without its own .git cannot run a nested status. Confirm this from
// the index, since submodule status reports an error for unmapped paths. Decline before status if
// the clone can fetch, a configured filter could run, or Git's default gitlink policy was changed.
function uninitializedGitlinks(git: Git): boolean {
  if (promisor(git)) return false;
  const config = git([
    "config",
    "--get-regexp",
    String.raw`^(filter\..*\.(clean|process)|diff\.ignoresubmodules|submodule\..*\.ignore)$`,
  ]);
  if (config.code !== 1) return false;
  const prefix = git(["rev-parse", "--show-prefix"]);
  if (prefix.code !== 0 || prefix.text !== "\n") return false;
  const top = git(["rev-parse", "--show-toplevel"]);
  const index = git(["ls-files", "--stage", "--full-name", "-z"]);
  if (top.code !== 0 || index.code !== 0) return false;
  try {
    const topPath = UTF8_PATH.decode(top.stdoutBytes).slice(0, -1);
    const root = topPath === "/" ? "" : topPath;
    const records = UTF8_PATH.decode(index.stdoutBytes).split("\0");
    const links = records.filter((line) => line.startsWith("160000 "));
    return (
      links.length > 0 &&
      links.every((line) => {
        const tab = line.indexOf("\t");
        const path = line.slice(tab + 1);
        return (
          tab >= 0 &&
          !path.split("/").some((part) => part === "" || part === "." || part === "..") &&
          lstatSync(`${root}/${path}/.git`, { throwIfNoEntry: false }) === undefined
        );
      })
    );
  } catch {
    return false;
  }
}

/** The recorded dirty state: `--dirty`, else the status of a checkout at the reviewed head. */
function dirtyState(git: Git, a: Row, head: string): boolean {
  if (truthy(a.dirty) || reviewCommit(git, "HEAD") !== head) return a.dirty === true;
  const unlike = unlikePython(git);
  if (unlike !== undefined) throw new Defer(`${unlike} change what Python's git status reads`);
  const modules = git(["submodule", "status"]);
  const hasModules = modules.code !== 0 || strip(modules.stdout) !== "";
  if (hasModules && !uninitializedGitlinks(git))
    throw new Defer("a submodule change what Python's git status reads");
  const status = git(["status", "--porcelain=v1", "--untracked-files=no"]);
  if (status.code === 0) return strip(status.text) !== "";
  if (promisor(git)) throw new Defer("Python's git status fetches from the promisor remote");
  throw new PyValueError(GIT_DIR_CHECK);
}

/** `orch_review_candidate.capture(core, a, root, base, result, counts)`. */
function captureCandidate(git: Git, a: Row, base: string): Row | undefined {
  const tree = lower(a.head);
  const kind = git(["cat-file", "-t", tree]);
  if (kind.code !== 0 || kind.text !== "tree\n") return undefined;
  const flagDisqualified =
    truthy(a.dirty) ||
    defined(a.delta_from) ||
    truthy(a.resolves) ||
    defined(a.rebase_from) ||
    defined(a.merge_from);
  if (flagDisqualified) throw new PyValueError(CANDIDATE_ONLY);
  if (truthy(a.from_report)) throw new Defer("a tree SHA from report needs Python");
  const hasCounts = Array.isArray(a.finding_class)
    ? a.finding_class.length > 0
    : truthy(a.finding_class);
  if (a.result !== "clean" || hasCounts) throw new PyValueError(CANDIDATE_ONLY);
  return {
    base,
    head: tree,
    dirty: true,
    _candidate: true,
    evidence: evidencePointers(a.evidence, a.report),
  };
}

function missing(git: Git, flag: string, value: unknown): never {
  if (promisor(git)) throw new Defer("Python's git fetches the commit from the promisor remote");
  throw new PyValueError(
    `--${flag} ${shown(value)}: commit unavailable; point --repo-dir at a checkout containing ` +
      `${shown(value)} and rerun review-round`,
  );
}

/**
 * The `{base, head, dirty, evidence[, delta_from]}` fields of a row reviewed against `--base`.
 * `tip` is the target tip of the review (undefined without a target); `print` takes the
 * "review base" line Python prints when it moves the base to the merge base.
 */
export function reviewedRange(
  git: Git,
  a: Row,
  tip: string | undefined,
  print: (line: string) => void,
  repoDir?: string,
): Row {
  requireHead(a.head);
  if (!isCommitSha(lower(a.base)))
    throw new PyValueError(
      `--base ${shown(a.base)}: pass --base with the full reviewed base SHA and rerun review-round`,
    );
  const base = reviewCommit(git, a.base);
  const head = reviewCommit(git, a.head);
  if (base !== undefined && head === undefined) {
    const candidate = captureCandidate(git, a, base);
    if (candidate !== undefined) return candidate;
  }
  if (base === undefined) return missing(git, "base", a.base);
  if (head === undefined) return missing(git, "head", a.head);
  const resolution = resolveReviewedBase(git, a, repoDir, base, head, tip);
  if (!resolution.ok) throw new PyValueError(resolution.error);
  const resolved = resolution.base;
  if (resolved !== base) print(`review base: ${base} -> ${resolved} (merge-base)`);
  const wanted = typeof a.delta_from === "string" && a.delta_from !== "";
  const delta = wanted ? reviewCommit(git, a.delta_from) : undefined;
  if (wanted && delta === undefined && isCommitSha(lower(a.delta_from)) && promisor(git))
    throw new Defer("Python's git fetches the commit from the promisor remote");
  if (wanted && (delta === undefined || delta === head || !isCommitSha(lower(a.delta_from))))
    throw new PyValueError("pass a distinct reviewed commit SHA with --delta-from");
  const evidence = evidencePointers(a.evidence, a.report);
  return {
    base: resolved,
    head,
    dirty: dirtyState(git, a, head),
    evidence,
    ...(delta === undefined ? {} : { delta_from: delta }),
  };
}

/** `reviewed_range` over the checkout with the caller's environment, as `core._git` runs git there. */
export const checkoutRange =
  (env: GitContext["env"]) =>
  (repoDir: string, a: Row, tip: string | undefined, print: (line: string) => void): Row =>
    reviewedRange(checkoutGit({ cwd: repoDir, env }), a, tip, print, repoDir);
