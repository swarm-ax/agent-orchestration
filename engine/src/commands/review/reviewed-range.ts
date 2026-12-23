// The range of a review row with `--base`, matching reviewed_range, review_head, review_merge_base
// and review_evidence in orch_review_inputs.py. git answers through the checkout context
// (`checkoutGit`; `checkoutRange` in production), as Python's `core._git` does. What needs the
// forge or a long diagnosis defers to Python: a tree SHA as the head (a staged candidate), a base
// that cannot be verified against the target, and an evidence value that is not a pointer.
import { pyRepr } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import type { GitContext } from "../../review-pack/hermetic-git.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { isCommitSha, reviewCommit } from "./refs.ts";
import type { Git } from "./refs.ts";
import { Defer } from "./report-text.ts";

const POINTER = pythonRegex(
  String.raw`\A(?:[A-Za-z0-9][A-Za-z0-9._:-]*|https?://[^\s/@?#]+(?:/[^\s?#]*)?)\Z`,
);
const GIT_DIR_CHECK = "use a readable review checkout so its dirty-tree status can be recorded";

const shown = (value: unknown): string => (typeof value === "string" ? pyRepr(value) : "None");
const lower = (value: unknown): string => (typeof value === "string" ? value.toLowerCase() : "");

/** `review_head`: the head must be a full commit SHA. */
function requireHead(value: unknown): void {
  if (typeof value === "string" && isCommitSha(value.toLowerCase())) return;
  const rejected = typeof value === "string" ? pyRepr(value) : "missing";
  throw new PyValueError(
    `--head ${rejected}: pass --head with the full reviewed commit SHA and rerun review-round`,
  );
}

/** `_landing_merge_base`: the one merge base of `tip` and `head`, else undefined. */
function mergeBase(git: Git, tip: string, head: string): string | undefined {
  const result = git(["merge-base", "--all", tip, head]);
  const base = strip(result.text);
  return result.code === 0 && isCommitSha(base) ? base : undefined;
}

/**
 * `review_merge_base` with the checkout's target tip known (or none): the merge base to review
 * against. A base Python would reject or look up on the forge defers.
 */
function resolvedBase(git: Git, base: string, head: string, tip: string | undefined): string {
  if (tip !== undefined && !isCommitSha(tip)) throw new Defer("the target tip is not a SHA");
  const merged = mergeBase(git, base, head);
  if (tip === undefined) {
    if (merged === base) return base;
    throw new Defer("the default tip is read from the forge remotes");
  }
  // A commit is its own ancestor, so Python's `supplied == target_tip` shortcut is this call too.
  const onTarget = git(["merge-base", "--is-ancestor", base, tip]).code === 0;
  if (merged !== undefined && (onTarget || merged === base)) return merged;
  throw new Defer("the base cannot be verified against the target");
}

/** `review_evidence`: the distinct pointers, or the error the command prints. */
function evidencePointers(evidence: unknown, report: unknown): string[] {
  const given: unknown[] = Array.isArray(evidence) ? evidence : [];
  const pointers: string[] = [];
  for (const value of given) {
    if (typeof value !== "string" || !POINTER.test(value))
      throw new Defer("the evidence is not a pointer; Python explains why");
    if (!pointers.includes(value)) pointers.push(value);
  }
  if (pointers.length === 0 && !truthy(report))
    throw new PyValueError("pass --evidence with a result label or URL, or link the review report");
  return pointers;
}

function missing(flag: string, value: unknown): never {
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
): Row {
  requireHead(a.head);
  if (!isCommitSha(lower(a.base)))
    throw new PyValueError(
      `--base ${shown(a.base)}: pass --base with the full reviewed base SHA and rerun review-round`,
    );
  const base = reviewCommit(git, a.base);
  const head = reviewCommit(git, a.head);
  if (base !== undefined && head === undefined) {
    const kind = git(["cat-file", "-t", lower(a.head)]);
    if (kind.code === 0 && kind.text === "tree\n") throw new Defer("a tree SHA is a candidate");
  }
  if (base === undefined) return missing("base", a.base);
  if (head === undefined) return missing("head", a.head);
  const resolved = resolvedBase(git, base, head, tip);
  if (resolved !== base) print(`review base: ${base} -> ${resolved} (merge-base)`);
  const wanted = typeof a.delta_from === "string" && a.delta_from !== "";
  const delta = wanted ? reviewCommit(git, a.delta_from) : undefined;
  if (wanted && (delta === undefined || delta === head || !isCommitSha(lower(a.delta_from))))
    throw new PyValueError("pass a distinct reviewed commit SHA with --delta-from");
  const evidence = evidencePointers(a.evidence, a.report);
  let dirty = a.dirty === true;
  if (!truthy(a.dirty) && reviewCommit(git, "HEAD") === head) {
    const status = git(["status", "--porcelain=v1", "--untracked-files=no"]);
    if (status.code !== 0) throw new PyValueError(GIT_DIR_CHECK);
    dirty = strip(status.text) !== "";
  }
  return {
    base: resolved,
    head,
    dirty,
    evidence,
    ...(delta === undefined ? {} : { delta_from: delta }),
  };
}

/** `reviewed_range` over the checkout with the caller's environment, as `core._git` runs git there. */
export const checkoutRange =
  (env: GitContext["env"]) =>
  (repoDir: string, a: Row, tip: string | undefined, print: (line: string) => void): Row =>
    reviewedRange(checkoutGit({ cwd: repoDir, env }), a, tip, print);
