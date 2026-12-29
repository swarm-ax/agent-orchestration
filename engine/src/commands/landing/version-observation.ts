import { shellQuote } from "../../commands-dispatch/pycompat.ts";
// Whether two reviewed ranges carry the same patch: `VersionObservation` in orch_gate_version_io.py
// and `classify_version` in orch_gate_version.py. Every answer comes from Git objects, never from
// matching patch hashes alone. An observation serves one repository and one reading of the target.
import { GIT_TIMEOUT_CODE, type GitResult } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import type { Row } from "../review/projection.ts";
import { isCommitSha, uniqueMergeBase, type Git } from "../review/refs.ts";
import { Defer } from "../review/report-text.ts";
import { parseForgeItem } from "./forge-item.ts";
import { matchesUnionConflict } from "./version-union-conflict.ts";

const defer = (why: string): never => {
  throw new Defer(why);
};
export type VersionSource = Readonly<{
  kind: "manual" | "historical" | "live" | "snapshot";
  identifier: string;
}>;
export type VersionTarget = Readonly<{ ref: string; tip: string; remote: string | null }>;
export type VersionFacts = Readonly<{
  tag: "facts";
  subject: string;
  source: VersionSource;
  supplied: string | null;
  base: string;
  head: string;
  tree: string;
  target: VersionTarget | null;
  patch: string | null;
  diff: string | null;
}>;
export type Unavailable = Readonly<{ tag: "unavailable"; missing: string }> &
  Readonly<{ endpoints: readonly string[]; recovery: string }>;
export type VersionReplay = Readonly<{ tag: "replay"; forward: boolean }> &
  Readonly<{ tree: string | null; conflict: boolean; unionConflict: boolean }>;
export type VersionComparison = Readonly<{
  kind:
    | "unknown"
    | "identical"
    | "patch-changed"
    | "base-update-preserving-patch"
    | "base-rewrite-preserving-patch"
    | "base-update-union-conflict";
  exact: boolean;
  headMoved: boolean;
  targetMoved: boolean;
  samePatch: boolean | null;
  replay: VersionReplay | null;
  error: Unavailable | null;
}>;
/** The fields of `orch_gate_target.Target` that name objects and where to fetch them. */
export type ObservedTarget = Readonly<Record<"tip" | "branch" | "remote", string | null>>;
type ReplayOptions = Readonly<{ allowRewrite?: boolean; allowUnionConflict?: boolean }>;
type Range = readonly [base: string, head: string];

const TREE = "^{tree}";
const UPGRADE = "upgrade Git to support git merge-tree --write-tree";
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export function strict(git: Git): Git {
  return (args, input) => {
    const res = git(args, input);
    try {
      // The overlap probe compares these payloads as bytes. Paths, object IDs,
      // front matter and diagnostics still require unambiguous text.
      const bytes =
        (args[0] === "merge-file" && args.includes("--stdout")) ||
        (args[0] === "cat-file" && args[1] === "blob" && args[2]?.includes(":"));
      if (bytes !== true) UTF8.decode(res.stdoutBytes);
    } catch {
      return defer("non-utf8 git output");
    }
    if (res.stderr.includes("\uFFFD")) return defer("non-utf8 git output");
    return res;
  };
}
const unavailable = (
  missing: string,
  endpoints: readonly string[],
  recovery: string,
): Unavailable => ({ tag: "unavailable", missing, endpoints, recovery });
const unknown = (error: Unavailable): VersionComparison => ({
  kind: "unknown",
  exact: false,
  headMoved: false,
  targetMoved: false,
  samePatch: null,
  replay: null,
  error,
});
const sameTarget = (a: VersionTarget | null, b: VersionTarget | null): boolean =>
  a === null || b === null ? a === b : a.ref === b.ref && a.tip === b.tip && a.remote === b.remote;
const retargeted = (a: VersionFacts, b: VersionFacts): boolean =>
  a.target !== null && b.target !== null && a.target.ref !== b.target.ref;

const samePatch = (a: string, b: string): boolean | null => (a === "" || b === "" ? null : a === b);

/** Whether a replay ended: off the old base, or with a tree or a conflict but not both. */
const decided = ({ forward, tree, conflict }: VersionReplay): boolean =>
  !forward || conflict !== ((tree ?? "") !== "");

/** `row[field]`, which raises KeyError in Python when the field is absent. */
const field = (row: Row, name: string): unknown =>
  Object.hasOwn(row, name) ? row[name] : defer("missing receipt field");
const text = (value: unknown): string =>
  typeof value === "string" ? value : defer("malformed version receipt");
const optional = (value: unknown): string | null =>
  value === undefined || value === null ? null : text(value);
/** `str(oid)` for an endpoint that may be absent. */
function endpoint(value: unknown): string {
  if (value === null) return "None";
  return typeof value === "string" ? value : defer("non-string version endpoint");
}

function replayKind(
  replay: VersionReplay,
  tree: string,
  changedTarget: boolean,
  options: ReplayOptions,
): VersionComparison["kind"] {
  if (replay.tree !== tree || replay.conflict) return "patch-changed";
  if (replay.unionConflict === true)
    return options.allowUnionConflict === true && replay.forward && !changedTarget
      ? "base-update-union-conflict"
      : "patch-changed";
  if (replay.forward && !changedTarget) return "base-update-preserving-patch";
  return options.allowRewrite === true ? "base-rewrite-preserving-patch" : "patch-changed";
}

/** `classify_version`: `replay` is the proof for two different bases. */
export function classifyVersion(
  old: VersionFacts | Unavailable,
  now: VersionFacts | Unavailable,
  replay: VersionReplay | Unavailable | null = null,
  allowRewrite = false,
  allowUnionConflict = false,
): VersionComparison {
  if (old.tag === "unavailable") return unknown(old);
  if (now.tag === "unavailable") return unknown(now);
  const sameBase = old.base === now.base;
  const sameHead = old.head === now.head;
  const facts = (
    kind: VersionComparison["kind"],
    proof: VersionReplay | null = null,
    error: Unavailable | null = null,
  ): VersionComparison => ({
    kind,
    exact: sameBase && sameHead,
    headMoved: !sameHead,
    targetMoved: !sameTarget(old.target, now.target),
    samePatch: samePatch(old.patch ?? "", now.patch ?? ""),
    replay: proof,
    error,
  });
  const ends = [old.base, old.head, now.base, now.head];
  const recovery = "restore the reviewed objects and retry review-round";
  const problem = (missing: string): VersionComparison =>
    facts("unknown", null, unavailable(missing, ends, recovery));
  if (old.subject !== now.subject || (sameHead && old.tree !== now.tree))
    return problem("consistent version evidence");
  if (sameBase) return facts(old.tree === now.tree ? "identical" : "patch-changed");
  const changedTarget = retargeted(old, now);
  if (changedTarget && !allowRewrite) return facts("patch-changed");
  if (replay?.tag === "unavailable") return facts("unknown", null, replay);
  if (replay === null || !decided(replay)) return problem("verified replay");
  return facts(
    replayKind(replay, now.tree, changedTarget, { allowRewrite, allowUnionConflict }),
    replay,
  );
}

export class VersionObservation {
  private readonly git: Git;
  private readonly rawGit: Git;
  private readonly root: string;
  private readonly subject: string;
  private readonly target: ObservedTarget | null;
  /** The commits, and `HEAD^{tree}` names, that Git confirmed. */
  private readonly objects = new Map<string, string>();

  constructor(git: Git, root: string, subject: string, target: ObservedTarget | null = null) {
    // Python waits for Git here, so a timeout must not read as a missing object.
    this.rawGit = (args, input) => {
      const result = git(args, input);
      return result.code === GIT_TIMEOUT_CODE ? defer("git timed out") : result;
    };
    this.git = strict(this.rawGit);
    this.root = root;
    this.subject = subject;
    this.target = target;
  }

  private unknown(missing: string, ...ends: readonly string[]): Unavailable {
    const remote = this.target?.remote ?? "";
    const branch = this.target?.branch ?? "";
    const probe = this.git(["rev-parse", "--is-shallow-repository"]);
    const shallow = probe.code === 0 && probe.text === "true\n";
    const fetch = ["git", "-C", this.root, "fetch"];
    if (shallow) fetch.push("--unshallow");
    if (remote !== "") {
      fetch.push(remote);
      if (!shallow && branch !== "") {
        fetch.push("refs/heads/" + branch);
        const item = parseForgeItem(this.subject);
        if (item?.repo.startsWith("github.com/") === true)
          fetch.push(`refs/pull/${item.itemId}/head`);
      }
    } else if (!shallow) fetch.push("--all");
    const instead = "or point --repo-dir at a checkout containing these objects";
    const recovery = `run ${fetch.map(shellQuote).join(" ")} ${instead}`;
    return unavailable(missing, ends, recovery);
  }

  /** `load_objects`: one batch confirms the exact commits (a tag, tree or blob is none) and trees. */
  loadObjects(row: Row, prior: Row): void {
    const ids = [row.base, row.head, prior.base, prior.head, this.target?.tip];
    const wanted = new Set<string>();
    for (const oid of ids)
      if (typeof oid === "string" && isCommitSha(oid)) wanted.add(oid).add(oid + TREE);
    const names = [...wanted].filter((name) => !this.objects.has(name));
    if (names.length === 0) return;
    const input = new TextEncoder().encode(names.map((name) => name + "\n").join(""));
    const batch = ["cat-file", "--batch-check=%(objectname) %(objecttype)"];
    const result = this.git(batch, input);
    if (result.code !== 0) return;
    const output = result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : result.stdout;
    const lines = output.split("\n");
    if (lines.length !== names.length) return;
    for (const [index, name] of names.entries()) {
      const [oid = "", kind, ...rest] = (lines[index] ?? "").split(" ");
      const named = name.endsWith(TREE) ? kind === "tree" : kind === "commit" && oid === name;
      if (named && rest.length === 0 && isCommitSha(oid)) this.objects.set(name, oid);
    }
  }

  /** `read`: the version of one range; `loadObjects` must have read its commits. */
  read(
    row: Row,
    source: VersionSource,
    target: VersionTarget | null = null,
    resolved = "",
  ): VersionFacts | Unavailable {
    const start = endpoint(field(row, "base"));
    const head = endpoint(field(row, "head"));
    const lost = (missing: string) => this.unknown(missing, start, head);
    if (!isCommitSha(start) || !isCommitSha(head)) return lost("full commit IDs");
    if (!this.objects.has(start) || !this.objects.has(head)) return lost("reviewed commits");
    const base = resolved === "" ? uniqueMergeBase(this.git, start, head) : resolved;
    if (base === undefined) return lost("unique merge-base");
    const tree = this.objects.get(head + TREE);
    if (tree === undefined) return lost("root tree");
    const patch = optional(row.patch_id);
    const diff = row.version_diff === undefined ? "absent" : optional(row.version_diff);
    const range = { source, supplied: start, base, head, tree, target, patch, diff };
    return { tag: "facts", subject: this.subject, ...range };
  }

  /** Reject base rollbacks and disjoint histories before running a non-ancestor replay. */
  private checkRewrite(
    oldBase: string,
    newBase: string,
    ends: readonly string[],
  ): VersionReplay | Unavailable | undefined {
    const back = this.git(["merge-base", "--is-ancestor", newBase, oldBase]);
    if (back.code === 0)
      return { tag: "replay", forward: false, tree: null, conflict: false, unionConflict: false };
    if (back.code !== 1) return this.unknown("base ancestry", ...ends);
    const common = this.git(["merge-base", oldBase, newBase]);
    if (common.code === 1)
      return { tag: "replay", forward: false, tree: null, conflict: false, unionConflict: false };
    if (common.code !== 0) return this.unknown("base ancestry", ...ends);
    return undefined;
  }

  /** Run `git merge-tree --write-tree`, falling back to implicit base only on forward replays. */
  private runMergeTree(
    old: VersionFacts,
    now: VersionFacts,
    forward: boolean,
    ends: readonly string[],
    union: boolean,
  ) {
    const merge = ["merge-tree", "--write-tree"];
    const flags = union ? ["-z"] : [];
    const read = union ? this.rawGit : this.git;
    let result = read([...merge, ...flags, "--merge-base=" + old.base, now.base, old.head]);
    if (result.code === 129) {
      if (!forward || uniqueMergeBase(this.git, now.base, old.head) !== old.base)
        return unavailable("explicit merge-base replay", ends, UPGRADE + " --merge-base");
      result = this.git([...merge, now.base, old.head]);
    }
    if (result.code === 129) return unavailable("ort replay", ends, UPGRADE);
    return result;
  }

  /** Replay the old change on the new base; only Git's own merge result proves it is preserved. */
  private replay(
    old: VersionFacts,
    now: VersionFacts,
    options: ReplayOptions,
  ): VersionReplay | Unavailable {
    const ends = [old.base, old.head, now.base, now.head];
    const ancestry = this.git(["merge-base", "--is-ancestor", old.base, now.base]);
    if (ancestry.code === 1 && options.allowRewrite !== true)
      return { tag: "replay", forward: false, tree: null, conflict: false, unionConflict: false };
    if (ancestry.code !== 0 && ancestry.code !== 1) return this.unknown("base ancestry", ...ends);
    const forward = ancestry.code === 0;
    if (!forward) {
      const rejected = this.checkRewrite(old.base, now.base, ends);
      if (rejected !== undefined) return rejected;
    }
    const union = options.allowUnionConflict === true && forward && !retargeted(old, now);
    const result = this.runMergeTree(old, now, forward, ends, union);
    if ("tag" in result) return result;
    const nul = union && result.stdout.includes("\0");
    if (nul && result.code === 1 && matchesUnionConflict(this.rawGit, old, now, result.stdoutBytes))
      return { tag: "replay", forward, tree: now.tree, conflict: false, unionConflict: true };
    return this.replayTree(result, now.tree, ends, forward, nul);
  }

  private replayTree(
    result: GitResult,
    newTree: string,
    ends: readonly string[],
    forward: boolean,
    nul: boolean,
  ): VersionReplay | Unavailable {
    const tree = result.stdout.split(nul ? "\0" : "\n")[0] ?? "";
    const isTree = () => {
      const kind = this.git(["cat-file", "-t", tree]);
      return kind.code === 0 && kind.text === "tree\n";
    };
    const conflict = result.code === 1;
    if (
      (result.code !== 0 && !conflict) ||
      !isCommitSha(tree) ||
      (!conflict && (nul ? result.stdout !== tree + "\0" : strip(result.text) !== tree)) ||
      (tree !== newTree && !isTree())
    )
      return this.unknown("ort replay tree", ...ends);
    return { tag: "replay", forward, tree: conflict ? null : tree, conflict, unionConflict: false };
  }

  /** `adapter_range` and `current` name the range review-round records; land-check has no such row. */
  adapterRange(): never {
    return defer("adapter version range");
  }
  current(): never {
    return defer("recorded version range");
  }

  /** `compare`: the change from the round `prior` to `now`. */
  compare(prior: Row, now: VersionFacts, options: ReplayOptions = {}): VersionComparison {
    const allowRewrite = options.allowRewrite === true;
    const target = recordedTarget(prior.version_target);
    if (target === undefined) {
      const recovery = "restore version_target from the original review receipt";
      return unknown(unavailable("historical target", [text(field(prior, "head"))], recovery));
    }
    const identifier = text(field(prior, "run_id"));
    const old = this.read(prior, { kind: "historical", identifier }, target);
    const moved =
      old.tag === "facts" && old.base !== now.base && (allowRewrite || !retargeted(old, now));
    return classifyVersion(
      old,
      now,
      moved ? this.replay(old, now, options) : null,
      allowRewrite,
      options.allowUnionConflict === true,
    );
  }

  /** `transition`: the change from the range `prior` to `base..head`. */
  transition(
    prior: Row,
    base: unknown,
    head: unknown,
    options: Readonly<{ allowUnionConflict?: boolean }> = {},
  ): VersionComparison {
    const row = { base, head };
    this.loadObjects(row, prior);
    const now = this.read(row, { kind: "manual", identifier: endpoint(head) });
    if (now.tag === "unavailable") return unknown(now);
    return this.compare({ run_id: field(prior, "head"), ...prior }, now, {
      allowUnionConflict: options.allowUnionConflict === true,
    });
  }

  /** `preserves`: whether `target` carries the patch reviewed at `source`. */
  preserves(source: Range, target: Range): boolean {
    const { kind } = this.transition({ base: source[0], head: source[1] }, target[0], target[1]);
    return kind === "identical" || kind === "base-update-preserving-patch";
  }
}

/** A receipt's `version_target`: null when absent, undefined when malformed. */
function recordedTarget(value: unknown): VersionTarget | null | undefined {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length !== 3) return undefined;
  const items: readonly unknown[] = value;
  const [ref, tip, remote] = items;
  if (typeof ref !== "string" || typeof tip !== "string") return undefined;
  if (remote !== null && typeof remote !== "string") return undefined;
  return { ref, tip, remote };
}
