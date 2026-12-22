// One reviewer turn under the reviews lock: _record_review (orch_review_rounds.py) from the turn lookup
// through the clean-review class checks, and _rebase_review_range. Every I/O step is a hook.
import { isAscii } from "../../commands-dispatch/pycompat.ts";
import { requireCoordinates } from "./cap-flow.ts";
import type { Coordinates } from "./cap-flow.ts";
import { movedReview } from "./moved.ts";
import type { Peer, ShadowMatch } from "./moved.ts";
import { isMap, put, truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { isCommitSha } from "./refs.ts";
import { Defer } from "./report-text.ts";
import { REVIEW_NONBLOCKING_CLASSES } from "./report.ts";
import { runKey, sameRun, shown } from "./resolutions.ts";
import type { Retry } from "./resolutions.ts";
import { hashKey, need, pyEquals, PythonRaises } from "./values.ts";

export interface TurnInput {
  /** The incoming review row: `event`, `run_id`, `repo`, `ref` and the recorded evidence. */
  readonly record: Row;
  /** The ref's review rows (`_review_rows`), in ledger order. */
  readonly rows: readonly Row[];
  /** Review rows on refs with the same cap key, deduplicated by `(ref, run key)` in first-seen order. */
  readonly peers: readonly Peer[];
  readonly rebaseFrom?: string | undefined;
  readonly mergeFrom?: string | undefined;
  readonly options: {
    readonly chain_automatic_merges?: unknown;
    readonly post_cap_fix_review?: unknown;
  };
  /** `--adjudicate` was given. */
  readonly adjudicate: boolean;
  /** `--base` and `--head`, which a turn after a cap decision must give in full. */
  readonly coordinates?: Coordinates | undefined;
}

export interface TurnHooks {
  readonly retry: Retry;
  /** `_review_commit(repo_dir, "HEAD")`. */
  readonly checkoutHead: () => string | undefined;
  /** `_review_history_context`: implementer context for a new turn. */
  readonly historyContext: () => Row;
  /** `_review_author_runs`: implementer run keys on the ref. */
  readonly implementerRuns: () => ReadonlySet<string>;
  /** `_review_deltas._has_full_coverage(earlier, base, delta)`. */
  readonly fullCoverage: (earlier: readonly Row[], base: unknown, delta: unknown) => boolean;
  readonly shadowMatch: ShadowMatch;
  /** `bind_staged(repo_dir, record, previous)`: the fields it binds, or why it refuses. */
  readonly bindCandidate: (record: Row, previous: Row) => Row | string;
  /** `_merge_request`: the reviewed merge source `[old_base, old_head]`, or why it refuses. */
  readonly mergeRequest: (record: Row) => readonly [unknown, unknown] | string;
  /** `gather(...) == args._review_target`, or why the target cannot be read. */
  readonly sameTarget: () => boolean | string;
}

export type Turn =
  | { readonly kind: "invalid"; readonly message: string }
  | {
      readonly kind: "turn";
      /** The turn's 1-based position among the ref's rows. */
      readonly n: number;
      readonly previous: Row;
      readonly earlier: readonly Row[];
      readonly record: Row;
      readonly effective: Row;
      /** `previous.resolves or []` and the --resolves values it lacks. */
      readonly saved: readonly unknown[];
      readonly added: readonly string[];
      readonly implementers: ReadonlySet<string>;
      /** The merge range a chained automatic merge asked to review. */
      readonly requested?: readonly [unknown, unknown] | undefined;
    };

const IGNORED = ["repo", "resolves", "checkout_head"];
const none = (value: unknown) => value === null || value === undefined;
const hasRangeDiff = (row: Row) =>
  ["scope", "old_base", "old_head"].some((key) => Object.hasOwn(row, key));
const invalid = (message: string): Turn => ({ kind: "invalid", message });

/** `_rebase_review_range`: the earlier reviewed range a rebased or merged turn compares against. */
export function rebaseReviewRange(
  value: string,
  row: Row,
  earlier: readonly Row[],
  flag: string,
): Row | string {
  if (!isAscii(value)) throw new Defer("str.lower");
  const text = value.toLowerCase();
  const cut = text.indexOf("..");
  const oldHead = cut < 0 ? text : text.slice(cut + 2);
  if (!isCommitSha(oldHead) || pyEquals(oldHead, need(row, "head")))
    return `pass a distinct full old head SHA or OLD_BASE..OLD_HEAD with ${flag}`;
  const bases = new Map<string, unknown>();
  for (const prior of earlier) {
    if (prior.head !== oldHead) continue;
    const excluded = need(row, "base");
    const base = prior.base;
    if (none(base) || pyEquals(base, excluded)) continue;
    const slot = hashKey(base);
    if (!bases.has(slot)) bases.set(slot, base);
  }
  if (cut >= 0) return { scope: "range-diff", old_base: text.slice(0, cut), old_head: oldHead };
  if (bases.size !== 1)
    return `pass the earlier reviewed OLD_BASE..OLD_HEAD with ${flag}, or use --delta-from on the same base`;
  return { scope: "range-diff", old_base: Array.from(bases.values())[0], old_head: oldHead };
}

function runList(value: unknown): readonly string[] {
  if (value === undefined) return [];
  if (Array.isArray(value) && value.every((run) => typeof run === "string")) return value;
  throw new Defer("--resolves membership outside a list of run IDs");
}

/** Python iteration of `finding_classes`: map keys, list items or string characters. */
function classItems(classes: unknown): readonly unknown[] {
  if (isMap(classes)) return Object.keys(classes);
  if (Array.isArray(classes)) return classes;
  if (typeof classes === "string") return Array.from(classes);
  throw new PythonRaises("finding classes are not iterable");
}

function movedMessage(record: Row, original: string | undefined, prior: Row, retry: Retry) {
  const spelling = sameRun(original, record.run_id) ? "" : ` as ${shown(original)}`;
  const classify =
    prior.result === "findings" && !truthy(prior.finding_classes)
      ? `classify it with --run-id ${shown(original)} and --finding-class CLASS; `
      : "";
  const head = shown(truthy(prior.head) ? prior.head : "(none)");
  return (
    `review turn ${shown(record.run_id)} is already recorded${spelling} for ${shown(prior.repo)} ` +
    `${shown(prior.ref)} at head ${head} with other evidence; ${classify}replay it only with that ` +
    `record's range and result, or dispatch a fresh reviewer turn and record it with ${retry(record, [])}`
  );
}

interface Ranged {
  readonly record: Row;
  readonly requested?: readonly [unknown, unknown];
}

/** Rebase or merge evidence (`--rebase-from`, `--merge-from`), or the message that rejects it. */
function ranged(
  input: TurnInput,
  previous: Row,
  record: Row,
  earlier: readonly Row[],
  hooks: TurnHooks,
): Ranged | string {
  const merge = input.mergeFrom !== undefined;
  const value = input.mergeFrom ?? input.rebaseFrom;
  if (value === undefined) return { record };
  const scope = merge ? "merge-resolution" : "range-diff";
  if (truthy(previous) && previous.scope !== scope)
    return `pass a new reviewer turn ID for the ${scope}`;
  const range = rebaseReviewRange(value, record, earlier, merge ? "--merge-from" : "--rebase-from");
  if (typeof range === "string") return range;
  const next = { ...record, ...range, scope };
  if (!merge || !truthy(input.options.chain_automatic_merges)) return { record: next };
  const requested = [need(next, "base"), need(next, "head")] as const;
  const source = hooks.mergeRequest(next);
  if (typeof source === "string") return source;
  return { record: { ...next, old_base: source[0], old_head: source[1] }, requested };
}

/** `previous.resolves or []`, and the explicit runs whose key it lacks; Python reads both only for --resolves. */
function resolves(previous: Row, explicit: readonly string[]): [unknown[], string[]] {
  if (explicit.length === 0) return [[], []];
  const saved: unknown = truthy(previous.resolves) ? previous.resolves : [];
  if (!Array.isArray(saved)) {
    // `key not in saved`: a number is not a container, and a string only holds string keys.
    const unkeyed = explicit.some((run) => runKey(run) === undefined);
    if (
      typeof saved === "number" ||
      typeof saved === "boolean" ||
      (typeof saved === "string" && unkeyed)
    )
      throw new PythonRaises("--resolves membership outside a container");
    throw new Defer("--resolves membership outside a list");
  }
  const keys = new Set(saved.filter((run) => typeof run === "string"));
  const withNone = saved.some((run) => run === null);
  const added = explicit.filter((run) => {
    const key = runKey(run);
    return key === undefined ? !withNone : !keys.has(key);
  });
  return [saved, added];
}

function sameTurnChanged(previous: Row, record: Row, added: readonly string[]): boolean {
  const changes = Object.entries(record).filter(([key]) => !IGNORED.includes(key));
  const prior = (key: string) => (Object.hasOwn(previous, key) ? previous[key] : undefined);
  return (
    changes.some(([key, value]) => !none(prior(key)) && !pyEquals(prior(key), value)) ||
    (added.length > 0 && changes.some(([key, value]) => !pyEquals(prior(key), value)))
  );
}

interface Located {
  readonly n: number;
  readonly previous: Row;
  readonly earlier: readonly Row[];
}

/** T1: the turn's position among the ref's rows, and the final range after a cap decision. */
function located({ record, rows, coordinates }: TurnInput, retry: Retry): Located | string {
  for (const key of ["event", "run_id", "repo", "ref"]) need(record, key);
  if (Array.isArray(record.repo) || isMap(record.repo)) throw new PythonRaises("unhashable repo");
  if (record.event !== "review-round") throw new Defer("self-review");
  const index = rows.findIndex((row) => sameRun(row.run_id, record.run_id));
  const n = index < 0 ? rows.length + 1 : index + 1;
  const previous: Row = rows[index] ?? {};
  if (truthy(previous.cap_decision)) {
    const missing = requireCoordinates(coordinates, previous, retry);
    if (missing !== undefined) return missing;
  }
  return { n, previous, earlier: rows.slice(0, n - 1) };
}

/** T1.5-T2: the record without `_candidate`, bound or with the checkout head, and the rebase range. */
function prepared(
  input: TurnInput,
  { previous, earlier }: Located,
  hooks: TurnHooks,
): Ranged | string {
  let record: Row = Object.fromEntries(
    Object.entries(input.record).filter(([key]) => key !== "_candidate"),
  );
  if (truthy(input.record._candidate)) {
    const bound = hooks.bindCandidate(record, previous);
    if (typeof bound === "string") return bound;
    record = { ...record, ...bound };
  } else {
    const checkout = truthy(previous.checkout_head) ? undefined : hooks.checkoutHead();
    if (truthy(checkout)) record = { ...record, checkout_head: checkout };
  }
  return ranged(input, previous, record, earlier, hooks);
}

interface Same {
  readonly effective: Record<string, unknown>;
  readonly explicit: readonly string[];
  readonly saved: readonly unknown[];
  readonly added: readonly string[];
}

/** T4: the same turn keeps its evidence and may only add --resolves. */
function sameTurn(previous: Row, record: Row, retry: Retry): Same | string {
  const explicit = runList(record.resolves);
  const [saved, added] = resolves(previous, explicit);
  if (truthy(previous) && sameTurnChanged(previous, record, added)) {
    const message = `use the original result and evidence for review ${shown(record.run_id)} or pass a new reviewer turn ID`;
    return explicit.length > 0
      ? `${message}; record the new report with ${retry(previous, explicit)}`
      : message;
  }
  const effective =
    truthy(previous) && added.length > 0 ? { ...previous } : { ...previous, ...record };
  return { effective, explicit, saved, added };
}

/** T5.2-T5.6: implementer context, the implementer runs, B5.1 and the delta coverage check. */
function authorChecks(
  input: TurnInput,
  { previous, earlier }: Located,
  record: Row,
  { effective, explicit }: Same,
  hooks: TurnHooks,
): ReadonlySet<string> | string {
  if (!truthy(previous))
    for (const [key, value] of Object.entries(hooks.historyContext())) put(effective, key, value);
  if (record.risk === "high") effective.risk = "high";
  const implementers =
    explicit.length > 0 || input.adjudicate || hasRangeDiff(effective)
      ? hooks.implementerRuns()
      : new Set<string>();
  const key = runKey(record.run_id);
  if (explicit.length > 0 && key !== undefined && implementers.has(key))
    return `implementer run ${shown(record.run_id)} cannot record --resolves; request an independent review and record with ${hooks.retry(effective, explicit)}`;
  const delta = effective.delta_from;
  if (!truthy(delta) || hasRangeDiff(effective)) return implementers;
  if (hooks.fullCoverage(earlier, need(effective, "base"), delta)) return implementers;
  return (
    `record the review of ${shown(delta)} first with clean-tree evidence on this base, or record a full review with ` +
    hooks.retry({ ...effective, delta_from: null }, [])
  );
}

/** T5.7-T5.8: the classes a clean review may carry. */
function classIssue(previous: Row, record: Row, effective: Row, result: unknown) {
  if (result !== "clean") return undefined;
  if (
    truthy(previous) &&
    !Object.hasOwn(previous, "finding_classes") &&
    Object.hasOwn(record, "finding_classes")
  )
    return "pass --finding-class for a review with findings";
  const classes = Object.hasOwn(effective, "finding_classes") ? effective.finding_classes : {};
  const nonblocking = REVIEW_NONBLOCKING_CLASSES as readonly unknown[];
  if (classItems(classes).some((kind) => !nonblocking.includes(kind)))
    return "pass only follow-up or accepted-risk --finding-class for a clean review";
  return undefined;
}

/** `_record_review` for a `review-round` turn, up to the cap and evidence checks. */
export function reviewTurn(input: TurnInput, hooks: TurnHooks): Turn {
  const turn = located(input, hooks.retry);
  if (typeof turn === "string") return invalid(turn);
  const range = prepared(input, turn, hooks);
  if (typeof range === "string") return invalid(range);
  const { record, requested } = range;
  const moved =
    input.peers.length > 0 ? movedReview(input.peers, record, hooks.shadowMatch) : undefined;
  if (moved !== undefined) return invalid(movedMessage(record, moved[0], moved[1], hooks.retry));
  const same = sameTurn(turn.previous, record, hooks.retry);
  if (typeof same === "string") return invalid(same);
  if (truthy(turn.previous.cap_cycle) || input.options.post_cap_fix_review === "once") {
    const target = hooks.sameTarget();
    if (typeof target === "string") return invalid(target);
    if (!target) return invalid("target changed; fetch the current target and rerun review-round");
  }
  const implementers = authorChecks(input, turn, record, same, hooks);
  if (typeof implementers === "string") return invalid(implementers);
  const { effective, saved, added } = same;
  const result = truthy(effective.result) ? effective.result : "findings";
  const issue = classIssue(turn.previous, record, effective, result);
  if (issue !== undefined) return invalid(issue);
  effective.result = result;
  return { kind: "turn", ...turn, record, effective, saved, added, implementers, requested };
}
