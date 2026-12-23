// --resolves for a review round: the run identity (orch_gate_identity_runs.py), the recorded row shape
// (_review_row_shape), _resolution_target, _resolution_issue and _resolution_source_ready
// (orch_review_rounds.py), _validate_resolutions (orch_review_receipts.py) up to its empty-delta
// and range checks, which take the returned (round, target) pairs, and the findings no review resolves.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { numberedRounds, refRounds, reviewOutcome, validFindingClasses } from "./outcome.ts";
import type { ReviewOptions } from "./outcome.ts";
import { isMap, projectedCounts, truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { isCommitSha } from "./refs.ts";
import { Defer } from "./report-text.ts";
import {
  REVIEW_BLOCKING_CLASSES,
  REVIEW_NONBLOCKING_CLASSES,
  REVIEW_RESULTS,
  validUnexecuted,
} from "./report.ts";

export type Retry = (row: Row, runs: readonly string[]) => string;
export type ResolutionCheck =
  | { readonly kind: "resolutions"; readonly resolutions: readonly (readonly [number, Row])[] }
  | { readonly kind: "invalid"; readonly message: string };

const PLAIN = pythonRegex(String.raw`^[A-Za-z0-9._:/-]+\Z`);
const MANIFEST = pythonRegex(String.raw`^[0-9a-f]{64}\Z`);
const HEX = pythonRegex(String.raw`^[0-9a-fA-F]{2}\Z`);
const nonblocking = (kind: string) =>
  (REVIEW_NONBLOCKING_CLASSES as readonly string[]).includes(kind);
const none = (value: unknown) => value === null || value === undefined;
const sha = (value: unknown) => typeof value === "string" && isCommitSha(value);

/** One `re.sub(r"%([0-9a-fA-F]{2})", chr(int(XX, 16)))` pass, left to right without overlaps. */
function unescaped(text: string): string {
  let out = "";
  for (let at = 0; at < text.length; at++) {
    const hex = text.slice(at + 1, at + 3);
    const escape = text[at] === "%" && HEX.test(hex);
    out += escape ? String.fromCharCode(Number.parseInt(hex, 16)) : (text[at] ?? "");
    if (escape) at += 2;
  }
  return out;
}

/**
 * `_runs.key`: the raw spelling when it holds 1-200 characters that match the plain alphabet after up
 * to four percent decodes. A string over 200 UTF-16 units but not over 200 code points holds an astral
 * character, which the alphabet rejects too.
 */
export function runKey(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "" || value.length > 200) return undefined;
  return PLAIN.test(decodedRun(value)) ? value : undefined;
}

/** `_runs._decoded`: up to four percent-decoding passes, stopping once no `%` is left. */
export function decodedRun(value: string): string {
  let text = value;
  for (let round = 0; round < 4 && text.includes("%"); round++) text = unescaped(text);
  return text;
}

export function sameRun(left: unknown, right: unknown): boolean {
  const key = runKey(left);
  return key !== undefined && key === runKey(right);
}

function rangeShape(row: Row): boolean {
  const { scope, base, old_base: oldBase, old_head: oldHead } = row;
  return (
    (scope === "range-diff" || scope === "merge-resolution") &&
    sha(oldBase) &&
    sha(oldHead) &&
    truthy(base) &&
    oldBase !== base &&
    oldBase !== oldHead &&
    oldHead !== row.head &&
    (scope === "range-diff" || none(row.delta_from))
  );
}

/** `_review_row_shape`; non-ASCII UNEXECUTED items defer when the rest of the row is valid. */
export function reviewRowShape(row: Row): boolean {
  const manifest = row.candidate_manifest_sha256;
  const resolves = Object.hasOwn(row, "resolves") ? row.resolves : [];
  const ranged = ["scope", "old_base", "old_head"].some((key) => Object.hasOwn(row, key));
  const valid =
    (!Object.hasOwn(row, "candidate_manifest_sha256") ||
      (typeof manifest === "string" && MANIFEST.test(manifest))) &&
    Array.isArray(resolves) &&
    resolves.every((run) => runKey(run) !== undefined) &&
    (!ranged || rangeShape(row)) &&
    (none(row.base)
      ? none(row.delta_from)
      : sha(row.base) &&
        sha(row.head) &&
        typeof row.dirty === "boolean" &&
        (none(row.delta_from) || sha(row.delta_from)));
  if (!valid || !Object.hasOwn(row, "unexecuted")) return valid;
  const unexecuted = validUnexecuted(row.unexecuted);
  if (unexecuted === undefined) throw new Defer("UNEXECUTED items need str.isprintable");
  return unexecuted;
}

export function resolutionSourceReady(row: Row, rounds: number, options: ReviewOptions): boolean {
  return (
    truthy(row.base) &&
    !Object.hasOwn(row, "unexecuted") &&
    row.dirty === false &&
    row.role !== "implementer" &&
    reviewRowShape(row) &&
    ["clean", "nonblocking"].includes(reviewOutcome(row, rounds, options))
  );
}

export function resolutionTarget(row: Row): boolean {
  return (
    runKey(row.run_id) !== undefined &&
    truthy(row.base) &&
    row.dirty === false &&
    ((REVIEW_RESULTS.slice(1) as unknown[]).includes(row.result) || truthy(row.unexecuted)) &&
    reviewRowShape(row)
  );
}

/** `_resolution_issue`: why `source` cannot resolve `target` (recorded at round `rounds`). */
export function resolutionIssue(
  source: Row,
  target: Row,
  rounds: number,
  options: ReviewOptions,
): string | undefined {
  if (source.result === "clean" || (target.result === "clean" && truthy(target.unexecuted)))
    return undefined;
  const result = target.result;
  if (result === "regression" || result === "design-gap")
    return `result ${result} requires a clean independent review`;
  if (reviewOutcome(target, rounds, options) === "redesign")
    return "outcome redesign requires a clean independent review";
  const counts = target.finding_classes;
  if (!validFindingClasses(counts))
    return "unclassified findings require a clean independent review";
  if (!REVIEW_BLOCKING_CLASSES.some((kind) => Object.hasOwn(counts, kind))) return undefined;
  const remaining = projectedCounts(source, options);
  if (
    source.result !== "findings" ||
    !validFindingClasses(remaining) ||
    !Object.keys(remaining).every(nonblocking)
  )
    return "blocking findings require a clean verdict or findings with only follow-up or accepted-risk";
  return undefined;
}

/** `str(value)` for a JSON scalar (absent is None); a container would need Python's repr, so it defers. */
export function shown(value: unknown): string {
  if (typeof value === "string" || Number.isSafeInteger(value)) return String(value);
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  throw new Defer("Python repr");
}

const points = (text: string) => Array.from(text, (char) => char.codePointAt(0) ?? 0);
/** Python's `sorted` string order: by code point, not by UTF-16 unit. */
function codePointOrder(left: string, right: string): number {
  const [a, b] = [points(left), points(right)];
  const at = a.findIndex((point, index) => point !== b[index]);
  return at < 0 ? a.length - b.length : (a[at] ?? 0) - (b[at] ?? -1);
}

function notReady(
  row: Row,
  round: number,
  options: ReviewOptions,
  runs: readonly string[],
): string {
  const reasons: string[] = [];
  const classes = row.finding_classes;
  const open = row.result === "findings" || row.result === "clean";
  if (
    options.block_followups_before_cap === true &&
    round < options.max_rounds &&
    open &&
    truthy(classes)
  )
    reasons.push("block_followups_before_cap is enabled");
  const blocking = isMap(classes) ? Object.keys(classes).filter((kind) => !nonblocking(kind)) : [];
  if (blocking.length > 0)
    reasons.push(`remaining findings: ${blocking.sort(codePointOrder).join(", ")}`);
  const policy = reasons.length > 0 ? ` (${reasons.join("; ")})` : "";
  return (
    `review ${shown(row.run_id)} needs a clean or non-blocking result on a committed range${policy} ` +
    `to record --resolves for ${runs.join(", ")}`
  );
}

/**
 * `_validate_resolutions` for the review `row` at ledger position `n` (1-based) over the ref's `rows`
 * and their `counts` (`numbered_rounds`, the row's last): the source check, then each --resolves
 * value in order. The caller still runs the empty-delta and range checks on the returned pairs.
 */
export function checkResolutions(
  row: Row,
  n: number,
  options: ReviewOptions,
  runs: readonly string[],
  rows: readonly Row[],
  retry: Retry,
  counts: readonly number[] = numberedRounds([...rows.slice(0, n - 1), row], options),
): ResolutionCheck {
  if (!Object.hasOwn(row, "run_id")) throw new TypeError("a resolving review needs a run_id");
  const runId = row.run_id;
  const invalid = (message: string): ResolutionCheck => ({ kind: "invalid", message });
  const round = counts.at(-1) ?? 0;
  if (!resolutionSourceReady(row, round, options))
    return invalid(
      `${notReady(row, round, options, runs)}; record this report with ${retry(row, [])} and follow its action`,
    );
  const targets = new Map<unknown, [number, Row]>();
  for (const [index, target] of rows.entries())
    if (resolutionTarget(target)) targets.set(target.run_id, [index + 1, target]);
  const resolutions: [number, Row][] = [];
  for (const run of runs) {
    const flag = `--resolves ${shellQuote(run)}`;
    const found = runKey(run) === undefined ? undefined : targets.get(run);
    if (found === undefined || sameRun(run, runId)) {
      const others = runs.filter((value) => !sameRun(value, run));
      return invalid(
        `${flag} requires an earlier findings run for this item; find the recorded ID and add it to ${retry(row, others)}`,
      );
    }
    const [m, prior] = found;
    if (m >= n)
      return invalid(
        `${run} was recorded after review ${shown(runId)}; request a later review and record it with ${retry(row, runs)}`,
      );
    const recorded = counts[m - 1] ?? 0;
    const issue = resolutionIssue(row, prior, recorded, options);
    if (issue !== undefined)
      return invalid(`${flag}: ${issue}; record the qualifying review with ${retry(row, runs)}`);
    resolutions.push([recorded, prior]);
  }
  return { kind: "resolutions", resolutions };
}

type Numbered = readonly [Row, number];
const ranged = (row: Row) =>
  ["scope", "old_base", "old_head"].some((key) => Object.hasOwn(row, key));
/** `blocks_landing`: an outcome other than clean or nonblocking. */
const blocks = ([row, n]: Numbered, options: ReviewOptions) =>
  !["clean", "nonblocking"].includes(reviewOutcome(row, n, options));
const listed = (row: Row): unknown[] => (Array.isArray(row.resolves) ? row.resolves : []);
/** The runs `_unresolved_reviews` drops: the --resolves of `reviews` that are no range-diff or a delta. */
const resolvedBy = (reviews: readonly Numbered[]) =>
  new Set(
    reviews
      .filter(([row]) => !ranged(row) || truthy(row.delta_from))
      .flatMap(([row]) => listed(row)),
  );

/** Which runs resolve nothing, and which reviews verify unexecuted items, as land-check rules them. */
export interface Independence {
  /** The `_review_author_runs` with roles implementer and orchestrator, and the `disqualified_runs`. */
  readonly authors: ReadonlySet<string>;
  /** `check_landing`'s qualifier for the review `row` over the ref's reviews up to it. */
  readonly verifies: (row: Row, reviewed: readonly Row[]) => boolean;
}

/** #1716: the rows are a PR's and its linked issues' rounds in ledger order. */
export interface LinkedRounds {
  /** The range the PR lands, which stands for the last round's. */
  readonly landing?: { readonly base?: unknown; readonly head?: unknown };
  /** Each row's ref: a round counts, a verifier reads, and a row under the PR's rule clears and
   *  verifies, only through its own ref's rows. */
  readonly refs?: readonly unknown[];
  /** A row's own rule in place of the PR's: whether it holds, whatever its range, outcome or items,
   *  until a --resolves of its run under any ref clears it; undefined keeps the PR's rule. */
  readonly blocking?: (index: number) => boolean | undefined;
}

/**
 * `pending_verification` without a landing range, accepted reviews or rebase errors: the runs whose
 * unexecuted items no later qualifying review of the same range verifies.
 */
function pending(
  checked: readonly Numbered[],
  options: ReviewOptions,
  refs: readonly unknown[],
  independence?: Independence,
) {
  const gaps = new Map<string, readonly [Row, unknown]>();
  for (const [index, [row, n]] of checked.entries()) {
    const key = runKey(row.run_id);
    if (Object.hasOwn(row, "unexecuted")) {
      if (key === undefined) throw new Error("repair the malformed required verification");
      gaps.set(key, [row, refs[index]]);
      continue;
    }
    if (gaps.size === 0 || row._implementer_run === true) continue;
    if (!resolutionSourceReady(row, n, options)) continue;
    const full = row.result === "clean" && !truthy(row.delta_from) && !ranged(row);
    const explicit = new Set(listed(row).map(runKey));
    const verified = [...gaps].filter(([run, [gap, ref]]) => {
      const same = ref === refs[index] && row.base === gap.base && row.head === gap.head;
      return same && (full || explicit.has(run));
    });
    const reviewed = checked
      .slice(0, n)
      .filter((_, at) => refs[at] === refs[index])
      .map(([review]) => review);
    if (verified.length > 0 && independence?.verifies(row, reviewed) === true)
      for (const [run] of verified) gaps.delete(run);
  }
  return new Set<unknown>(gaps.keys());
}

/**
 * The reviews among `rows` (the ref's reviews in ledger order, the recorded round last) that hold
 * landing, after `_review_resolution_rows`: every review of a committed clean-tree range that
 * `blocks_landing` and no --resolves clears (`_unresolved_reviews`), and the rounds whose unexecuted
 * items stay pending. On the last round's exact range only a review of that range clears one
 * (`_review_decisions` over the matching reviews). Python holds a review of another range only when
 * it is a `_resolution_target` or git matches its range to the round's (`matches_range`: text-only,
 * preserved, automatic merge, carried); the port has no git there, so it holds every one until a
 * --resolves clears it. Python takes that --resolves only from a review git matches as well, so an
 * `independence` reader must bring that check before resolutions count. Without `independence` no
 * run resolves anything. A delta keeps only its resolutions of non-blocking targets
 * (`_filter_delta_resolutions` checks the others in git), and neither a full review of a later range
 * nor a final cap decision (`_after_final_review`) clears a review. A round whose shape the strict
 * ledger read refuses throws. `linked` reads a PR's and its linked issues' rounds (#1716).
 */
export function openFindings(
  rows: readonly Row[],
  options: ReviewOptions,
  independence?: Independence,
  linked: LinkedRounds = {},
): Row[] {
  if (!rows.every(reviewRowShape)) throw new Error("repair the malformed review round");
  const refs = linked.refs ?? [];
  const counts = refRounds(rows, refs, options);
  const author = (run: unknown) => {
    const key = runKey(run);
    return independence === undefined || (key !== undefined && independence.authors.has(key));
  };
  const earlier = new Map<unknown, Numbered>();
  const checked = rows.map((raw, index): Numbered => {
    const n = index + 1;
    const row: Record<string, unknown> = {
      ...raw,
      _cap_round: counts[index] ?? 0,
      _implementer_run: author(raw.run_id),
    };
    if (Object.hasOwn(row, "resolves") && (!ranged(row) || truthy(row.delta_from))) {
      const ready = row._implementer_run === false && resolutionSourceReady(row, n, options);
      row.resolves = (ready ? listed(row) : []).filter((run) => {
        const target = earlier.get(run);
        if (target === undefined || resolutionIssue(row, ...target, options) !== undefined)
          return false;
        return !truthy(row.delta_from) || !blocks(target, options);
      });
    }
    if (typeof raw.run_id === "string" && resolutionTarget(row)) earlier.set(raw.run_id, [row, n]);
    return [row, n];
  });
  const last = linked.landing ?? rows.at(-1);
  const bound = ([row]: Numbered) => truthy(row.base) && row.dirty === false;
  const onRange = (numbered: Numbered) =>
    bound(numbered) && numbered[0].base === last?.base && numbered[0].head === last?.head;
  const cleared = (reviews: readonly Numbered[]) =>
    [resolvedBy(reviews), resolvedBy(reviews.filter(onRange))] as const;
  const across = cleared(checked);
  const within = new Map(
    [...new Set(refs)].map((ref) => [ref, cleared(checked.filter((_, at) => refs[at] === ref))]),
  );
  const held = pending(checked, options, refs, independence);
  return checked
    .filter((numbered, index) => {
      const run = runKey(numbered[0].run_id);
      const rule = linked.blocking?.(index) ?? (held.has(run) ? "held" : undefined);
      if (rule === "held") return true;
      if (!(rule ?? (bound(numbered) && blocks(numbered, options)))) return false;
      const [resolved, onLanding] =
        (rule === undefined ? within.get(refs[index]) : across) ?? across;
      return !(onRange(numbered) ? onLanding : resolved).has(run);
    })
    .map(([row]) => row);
}
