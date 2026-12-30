// The reads of `orch_gate_target` (X2, cases T-G3, T-G6-T-G9, T-G11, T-G12): one remote's target facts,
// the `--forge-state` file, the shape of a `--head` that is not a commit and the explicit range check.
// `ls-remote`, the tip's policy and the file are ports, so nothing here reaches the network or parses a
// policy file.
import { GIT_TIMEOUT_CODE } from "../../core/entry.ts";
import { splitLines, strip } from "../../core/yaml.ts";
import { shown } from "../../supervision/text.ts";
import { isCommitSha, reviewCommit, uniqueMergeBase, type Git } from "../review/refs.ts";
import { Defer, isAscii } from "../review/report-text.ts";
import { isReadError } from "./forge/errors.ts";
import type { Target, TargetPorts, TipPolicy } from "./ports.ts";
import { surrogateEscapeDecode } from "./remote-name.ts";
import { LandingTimeout } from "./stop.ts";
import { blankTarget, gitFix, type TargetFacts, type UnresolvedHead } from "./target-project.ts";

/** Where the reads run. */
export type FactReader = {
  readonly git: Git;
  readonly root: string;
  readonly ports: TargetPorts;
};

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const POST_CAP = "Review-options.post_cap_fix_review";

const noFacts = (remote: string, base: string | null): TargetFacts => ({
  remote,
  branch: null,
  named: false,
  tip: null,
  base,
  containsBase: false,
  containsHead: false,
  baseOnHead: false,
  policy: {},
  error: "",
  local: null,
  authority: null,
  compatibilityWarnings: [],
  skillHold: null,
  refetch: "",
});

/** What Node passes to Git as Python's `os.fsencode` does: no NUL, which Python refuses, and no lone
 * surrogate, which Python refuses or passes as a raw byte and Node writes as U+FFFD. */
const passable = (text: string): boolean => !text.includes("\0") && text.isWellFormed();

/**
 * The `Git` port as Python's `_run_git` reaches Git from `root`. An argument or path Node cannot pass
 * as Python does, and output Python's strict UTF-8 pipes cannot read, defer: Node would reach another
 * object or read another name.
 */
export function faithfulGit(git: Git, root: string): Git {
  return (args, input) => {
    if (![root, ...args].every(passable))
      throw new Defer("a Git argument holds NUL or a lone surrogate");
    const result = git(args, input);
    if (!(args.length === 1 && args[0] === "remote")) {
      try {
        utf8.decode(result.stdoutBytes);
      } catch {
        throw new Defer("Git output is not valid UTF-8");
      }
    }
    // Only the decoded stderr is kept: a U+FFFD may stand for bytes that are not UTF-8.
    if (result.stderr.includes("\ufffd")) throw new Defer("Git stderr may not be valid UTF-8");
    return result;
  };
}

/**
 * `_remote_names`: the `git remote` lines. A failed or timed-out read defers: Python runs it with no
 * deadline and reads a failure as no remotes, and an unreadable list must never pass for an empty one.
 * Non-UTF-8 bytes stay as surrogate escapes so listing them never drops other remotes.
 */
export function remoteNames(git: Git): string[] {
  const listed = git(["remote"]);
  if (listed.code === GIT_TIMEOUT_CODE) throw new Defer("git remote timed out");
  if (listed.code !== 0) throw new Defer(`git remote exited ${listed.code}`);
  const text = surrogateEscapeDecode(listed.stdoutBytes);
  const lines = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  return lines.filter((name) => name !== "");
}

/** The `--forge-state` JSON, or the live range in its place. */
export type ForgeState = Readonly<Record<string, unknown>>;

const isMap = (value: unknown): value is ForgeState =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `_review_state`: the `--forge-state` JSON at `path` when it names this head, target and a base branch. */
export function reviewState(
  ports: TargetPorts,
  path: string | undefined,
  head: string | null,
  ref: string,
): ForgeState {
  if (path === undefined || path === "") return {};
  let data: unknown;
  try {
    data = ports.readState(path);
  } catch (error) {
    // Python's `except (ValueError, OSError, RecursionError)`: no state. The readers defer before a
    // RecursionError; any other error reaches `gather`'s unknown target, and a `Defer` propagates.
    if (!isReadError(error)) throw error;
    return {};
  }
  if (!isMap(data) || (data["head"] ?? null) !== head || data["target"] !== ref) return {};
  const baseRef = data["base_ref"];
  return typeof baseRef === "string" && baseRef !== "" ? data : {};
}

/** `_head_shape`: empty, tree, blob, absent (a full SHA Git lacks) or other. */
export function headShape(git: Git, value: string): UnresolvedHead {
  if (value === "") return [value, "empty"];
  const sha = value.toLowerCase();
  if (!isCommitSha(sha)) return [value, "other"];
  const read = git(["cat-file", "-t", sha]);
  if (read.code !== 0) return [sha, "absent"];
  const kind = strip(read.text);
  return [sha, kind === "tree" || kind === "blob" ? kind : "other"];
}

/** `_range_error`: why Git cannot verify the reviewed range from an explicit `--base`, else "". */
export function rangeError(
  { git, root }: FactReader,
  supplied: string,
  base: string | null,
  head: string,
): string {
  if (supplied === "") return "--base is empty";
  if (base === null) return `--base ${supplied} is not a commit in this checkout`;
  if (uniqueMergeBase(git, base, head) !== undefined) return "";
  const reason = `--base ${base} and --head ${head} have no unique merge base`;
  const shallow = git(["rev-parse", "--is-shallow-repository"]);
  const unshallow = `; run ${gitFix(root, ["fetch", "--unshallow"])}`;
  return reason + (shallow.code === 0 && strip(shallow.text) === "true" ? unshallow : "");
}

/** `_policy`'s error text for an invalid tip policy, else "". */
export function policyError(loaded: TipPolicy, detail: boolean): string {
  const { errors, invalidFields, fields } = loaded;
  if (errors.length === 0) return "";
  if (!invalidFields.every(isAscii)) throw new Defer("non-ASCII policy field name");
  const names = invalidFields.toSorted((x, y) => (x < y ? -1 : Number(x > y))).join(", ");
  let error = `repair ${names === "" ? (loaded.sourceRel ?? "unreadable file") : names} in repo policy`;
  if (errors.some((message) => message.includes(POST_CAP)))
    error = `set ${POST_CAP} to "never" or "once" on the target and retry`;
  const options = Object.hasOwn(fields, "Review-options") ? fields["Review-options"] : undefined;
  if (detail && options !== undefined) error += ": " + shown(options, 160);
  if (invalidFields.length === 0) error = "repair live base policy: " + shown(errors[0] ?? "", 160);
  return error;
}

/** `_advertised`: the remote's default branch and, when it is a full SHA, its tip. */
function advertised(reader: FactReader, remote: string): readonly [string | null, string | null] {
  const out = reader.ports.lsRemote(remote);
  const lines = out === null ? [] : splitLines(out);
  const [ref = "", tip = ""] = lines;
  if (lines.length !== 2 || !ref.startsWith("ref: refs/heads/")) return [null, null];
  const sha = (tip.split("\t")[0] ?? "").toLowerCase();
  const branch = (ref.split("\t")[0] ?? "").slice("ref: refs/heads/".length);
  return [branch, isCommitSha(sha) ? sha : null];
}

/** `_refetch`: a fetch that restores a tip's missing objects, without a partial clone's filter. */
function refetch({ git, root }: FactReader, remote: string, branch: string): string {
  const promisor = git(["config", "--bool", "--get", `remote.${remote}.promisor`]);
  const filtered = promisor.code === 0 && strip(promisor.text) === "true";
  const unfiltered = filtered ? ["-c", `remote.${remote}.partialclonefilter=`] : [];
  return gitFix(root, [...unfiltered, "fetch", "--refetch", remote, branch]);
}

const ancestor = (git: Git, older: string, newer: string): boolean =>
  older === newer || git(["merge-base", "--is-ancestor", older, newer]).code === 0;

/** The target branch: the forge item's `base_ref`, the remote's HEAD symref or what the remote advertises. */
function located(reader: FactReader, remote: string, range: GatherRange) {
  const prefix = `refs/remotes/${remote}/`;
  const { baseRef } = range;
  if (baseRef !== null && baseRef !== "") return { branch: baseRef, authority: range.authority };
  const read = reader.git(["symbolic-ref", "--quiet", `${prefix}HEAD`]);
  const sym = strip(read.text);
  const branch = read.code === 0 && sym.startsWith(prefix) ? sym.slice(prefix.length) : "";
  if (branch !== "") return { branch, authority: null };
  const [named, authority] = advertised(reader, remote);
  return { branch: named ?? "", authority };
}

/** The `_gather` arguments after the remote: the review range and the forge item's base. */
export type GatherRange = {
  readonly head: string | null;
  readonly base: string | null;
  readonly baseRef: string | null;
  /** The forge base SHA for `baseRef`. */
  readonly authority: string | null;
  readonly detail: boolean;
};

/** `_gather`: one remote's target facts. */
export function gatherFacts(reader: FactReader, remote: string, range: GatherRange): TargetFacts {
  const { git } = reader;
  const { head, baseRef } = range;
  const { branch, authority } = located(reader, remote, range);
  if (branch === "") return noFacts(remote, range.base);
  const commit = `refs/remotes/${remote}/${branch}^{commit}`;
  const out = git(["rev-parse", "--verify", "--quiet", "--end-of-options", commit]);
  const local = out.code === 0 && isCommitSha(strip(out.text)) ? strip(out.text) : null;
  const authorized =
    authority === null || authority === "" ? undefined : reviewCommit(git, authority);
  const tip = authorized ?? local;
  const named = baseRef !== null && baseRef !== "";
  const facts = { ...noFacts(remote, range.base), branch, named, tip, local, authority };
  if (tip === null) return facts;
  let { base } = range;
  let [containsBase, baseOnHead] = [false, true];
  if (base === null) {
    base = uniqueMergeBase(git, tip, head ?? undefined) ?? null;
    containsBase = base !== null;
  } else {
    containsBase = ancestor(git, base, tip);
    baseOnHead = head === null || ancestor(git, base, head);
  }
  const containsHead = head !== null && ancestor(git, head, tip);
  const read = { ...facts, base, containsBase, baseOnHead, containsHead };
  const loaded = reader.ports.tipPolicy(tip);
  if (loaded === null) return { ...read, refetch: refetch(reader, remote, branch) };
  const error = policyError(loaded, range.detail);
  const invalid = new Set(loaded.invalidFields);
  const policy = Object.fromEntries(
    Object.entries(loaded.parsed).filter(([key]) => !invalid.has(key)),
  );
  const { warnings: compatibilityWarnings, skillHold } = loaded;
  return { ...read, policy, error, compatibilityWarnings, skillHold };
}

/** `gather`'s unknown target for an exception: a timeout, or Python's type name and message. */
export function unreadableTarget(error: Error): Target {
  const timedOut = error instanceof LandingTimeout;
  const detail = shown(error.message, 120);
  const reason = timedOut
    ? `target facts timed out (${detail})`
    : `target facts are unreadable (${error.name}: ${detail})`;
  const warnings = [`target unknown: ${reason}, so the checkout policy applies`];
  return Object.assign({}, blankTarget(null, null, null), {
    kind: "unreadable",
    reason,
    warnings,
    timedOut,
  });
}
