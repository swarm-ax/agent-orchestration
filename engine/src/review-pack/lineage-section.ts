// Read-only, fail-open PR lineage for review-pack: Git metrics, the r1 start, guard, budget event
// and the certified blobs the PR carries.
import { Buffer } from "node:buffer";
import { realpathSync, statSync } from "node:fs";

import { pythonRegex } from "../parity/regex.ts";
import {
  evaluateConvergence,
  type ConvergenceDecision,
  type ConvergenceInput,
} from "../review-budget/entry.ts";
import {
  classifyLineageOpenError,
  collapseCertifiedBlobs,
  evaluateLineageGuard,
  isSafeRelativePath,
  isStandardGeneratedFile,
  lineageAccess,
  resolveLineageStart,
  suggestSplitGroups,
  type CarriedBlob,
  type LineageGuardResult,
  type LineageStart,
  type SplitGroup,
} from "../state-store/entry.ts";
import { openStateSnapshot } from "../state-store/snapshot.ts";
import type { HermeticRange } from "./hermetic-git.ts";
import { lineageDisabled, readDerivedLineage } from "./lineage-derived.ts";
import { observeBlobs } from "./observed-blobs.ts";

export type LineageRequest = {
  readonly repo: string;
  readonly prRef: string;
  readonly linkedIssues: readonly string[];
  readonly stateDb?: string;
};

/** `collect_lineage_metrics` of a range: its production and non-generated files and their LOC. */
export type LineageMetrics = {
  readonly prodFiles: readonly string[];
  readonly allFiles: readonly string[];
  readonly prodLoc: number;
  readonly effectiveLoc: number;
};
type Started = Extract<LineageStart, { readonly status: "lineage" }>;
type LeftOut = { readonly files: number; readonly reason: string };
/** The first MAX_SPLIT_GROUPS groups, and a count with a reason for each file they leave out. */
type LineageSplit = { readonly groups: SplitGroup[]; readonly leftOut: LeftOut[] };
/** The pack's files that an admissible lineage donor certified at the same blob and deps. */
type LineageCarry =
  | { readonly status: "checked"; readonly certified: CarriedBlob[]; readonly leftOut: LeftOut[] }
  | { readonly status: "unavailable"; readonly reason: string; readonly action: string };
/** The pack's files and the range they come from, for the carry. */
type PackFiles = { readonly range: HermeticRange; readonly paths: readonly string[] };

export type LineageSection =
  | { readonly status: "unavailable"; readonly reason: string; readonly action: string }
  | (Omit<Started, "status" | "parent"> & {
      readonly status: "inferred";
      readonly parentPrRef: string | null;
      readonly parentProdLoc: number | null;
      readonly metrics: LineageMetrics;
      readonly guard: LineageGuardResult;
      readonly convergence: ConvergenceDecision | null;
      /** Split groups over the guard's files, when the guard blocks. */
      readonly split: LineageSplit | null;
      /** Null when there is no pack (`--sieve-only`) or it has no files. */
      readonly carry: LineageCarry | null;
    });

// Mirrors orch_review_lineage._NON_PROD_PATH_RE.
const nonProdPath = pythonRegex(
  String.raw`(?:^|/)(?:docs?|tests?|__tests__|specs?)(?:/|$)|(?:^|/)test_[^/]*\.py$|(?:_test|\.(?:test|spec))\.[^/]+$|\.(?:md|rst|txt)$`,
  "i",
);
const digits = pythonRegex(String.raw`^[0-9]+\Z`);
// The CLI flags' control rule; a report line escapes these instead of printing them.
const control = pythonRegex(String.raw`[\x00-\x1f\x7f-\x9f\u2028\u2029]`);
// Same switches as orch_review_lineage.is_degraded().
const degradedEnv = { AO_NO_DAEMON: "1", AO_ENGINE: "python" } as const;
// A blocked guard is a lineage v3 monolith; that budget event does not depend on round state.
const monolithProbe: ConvergenceInput = {
  state: "ordinary",
  round: 0,
  maxRounds: 0,
  verdict: "findings",
  isDelta: false,
  hardBlocking: 0,
  resolvedBlocking: 0,
  newBlocking: 0,
  consecutiveDivergingRounds: 0,
  designGap: false,
  surgicalSlotsRemaining: 0,
  lineageV3Monolith: true,
};

const unavailable = (reason: string, action: string): LineageSection => ({
  status: "unavailable",
  reason: reason.replaceAll("\r", " ").replaceAll("\n", " "),
  action,
});
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const storeAction = "check --state-db PATH or let the daemon create the state store";
// The report lists at most this many split groups and counts the files of the others.
const MAX_SPLIT_GROUPS = 20;
const plural = (amount: number, noun: string) => `${amount} ${noun}${amount === 1 ? "" : "s"}`;
const filesIn = (groups: readonly SplitGroup[]) =>
  groups.reduce((total, { files }) => total + files.length, 0);

function splitOf(tracked: readonly string[]): LineageSplit {
  const all = suggestSplitGroups(tracked);
  const groups = all.slice(0, MAX_SPLIT_GROUPS);
  const leftOut: { files: number; reason: string }[] = [];
  const more = all.length - groups.length;
  if (more > 0) {
    const reason = `in ${plural(more, "more group")} after the first ${MAX_SPLIT_GROUPS}`;
    leftOut.push({ files: filesIn(all) - filesIn(groups), reason });
  }
  const invalid = new Set(tracked).size - filesIn(all);
  if (invalid > 0) {
    const reason =
      'not paths Git can check out (absolute, or with an empty, ".", ".." or ".git" segment, ".git" in any letter case)';
    leftOut.push({ files: invalid, reason });
  }
  return { groups, leftOut };
}

function count(field: string): number {
  if (field === "-") return 0;
  if (!digits.test(field)) throw new Error("malformed git diff --numstat output");
  return Number(field);
}

/** Port of `collect_lineage_metrics` over the pack's own `base...head` range (hermetic numstat). */
export function collectMetrics(range: HermeticRange): LineageMetrics | undefined {
  const numstat = range.numstat();
  const loc = new Map<string, number>();
  const output = Buffer.from(numstat).toString("utf8");
  // A non-UTF-8 path would decode to U+FFFD and merge distinct identities.
  if (Buffer.compare(Buffer.from(output), numstat) !== 0) return undefined;
  for (const record of output.split("\0")) {
    if (record === "") continue;
    const first = record.indexOf("\t");
    const second = first < 0 ? -1 : record.indexOf("\t", first + 1);
    if (second < 0) throw new Error("malformed git diff --numstat output");
    const path = record.slice(second + 1);
    if (path === "") continue;
    const changed = count(record.slice(0, first)) + count(record.slice(first + 1, second));
    loc.set(path, (loc.get(path) ?? 0) + changed);
  }
  const all = [...loc.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const allFiles = all.filter((path) => !isStandardGeneratedFile(path));
  const prodFiles = allFiles.filter((path) => !nonProdPath.test(path));
  const sum = (paths: readonly string[]) =>
    paths.reduce((total, path) => total + (loc.get(path) ?? 0), 0);
  const prodLoc = sum(prodFiles);
  return {
    prodFiles,
    allFiles,
    prodLoc,
    effectiveLoc: prodFiles.length > 0 ? prodLoc : sum(allFiles),
  };
}

const carryRule =
  'names a certification is never stored for (a drive-like "X:" prefix, a backslash, or an empty, "." or ".." segment)';

/** The Git half (observeBlobs) and the store half (collapseCertifiedBlobs) on one snapshot. */
function carryOf(
  pack: PackFiles,
  access: ReturnType<typeof lineageAccess>,
  input: { readonly repo: string; readonly prRef: string; readonly start: LineageStart },
): LineageCarry {
  const { range, paths } = pack;
  try {
    const observed = observeBlobs(range, paths);
    const result = collapseCertifiedBlobs(access, { ...input, paths, observed });
    if (result.reason !== undefined)
      return { status: "unavailable", reason: result.detail ?? result.reason, action: storeAction };
    const skipped = new Set(paths.filter((path): boolean => !isSafeRelativePath(path))).size;
    const leftOut = skipped > 0 ? [{ files: skipped, reason: carryRule }] : [];
    return { status: "checked", certified: result.carried, leftOut };
  } catch (error) {
    const reason = `certified blobs unreadable: ${message(error)}`;
    return {
      status: "unavailable",
      reason,
      action: "review the pack as is: no file is collapsed as certified",
    };
  }
}

// `stateDb` comes from realpath(3): absolute (never a `file:` URI), symlinks resolved before "..".
function infer(
  request: LineageRequest,
  stateDb: string,
  metrics: LineageMetrics,
  pack: PackFiles | undefined,
): LineageSection {
  if (!statSync(stateDb).isFile())
    return unavailable("state-db is not a regular file", "pass a SQLite file as --state-db");
  const reader = openStateSnapshot(stateDb);
  try {
    const prodLoc = metrics.effectiveLoc;
    const access = lineageAccess(reader);
    // The start review-round r1 uses: a PR with a row builds only on PRs recorded before it.
    const start = resolveLineageStart(access, { ...request, ...metrics, prodLoc });
    if (start.status === "no-lineage") return unavailable(start.detail, storeAction);
    const { status: _status, parent, ...lineage } = start;
    const parentProdLoc = parent?.prodLoc;
    const guard = evaluateLineageGuard({
      depth: lineage.depth,
      prodLoc,
      ...(parentProdLoc === undefined ? {} : { parentProdLoc }),
    });
    // The guard's LOC counts production files, or every non-generated file when there are none.
    const tracked = metrics.prodFiles.length > 0 ? metrics.prodFiles : metrics.allFiles;
    return {
      status: "inferred",
      lineageId: lineage.lineageId,
      depth: lineage.depth,
      epoch: lineage.epoch,
      version: lineage.version,
      round: lineage.round,
      scopeRatchet: lineage.scopeRatchet,
      parentPrRef: parent?.prRef ?? null,
      parentProdLoc: parentProdLoc ?? null,
      metrics,
      guard,
      convergence: guard.allow ? null : evaluateConvergence(monolithProbe),
      split: guard.allow ? null : splitOf(tracked),
      carry:
        pack === undefined || pack.paths.length === 0
          ? null
          : carryOf(pack, access, { ...request, start }),
    };
  } finally {
    reader.close();
  }
}

/** `range.git` is the pinned range the pack's patch came from; `paths` are the pack's files, for
 * the certified-blob carry (undefined without a pack). */
export function readLineage(
  request: LineageRequest | undefined,
  range: { readonly base: string; readonly head: string; readonly git: HermeticRange } | undefined,
  paths?: readonly string[],
): LineageSection | undefined {
  if (request === undefined) return undefined;
  if (range === undefined)
    return unavailable(
      "lineage needs a Git range, not a --diff file",
      "rerun with --base SHA --head SHA",
    );
  const degraded = Object.entries(degradedEnv).find(([name, value]) => process.env[name] === value);
  if (degraded !== undefined)
    return unavailable(
      `degraded mode (${degraded.join("=")}) skips state-store reads`,
      `unset ${degraded[0]} to read the state store`,
    );
  const disabled = lineageDisabled(process.env);
  if (disabled !== undefined) return disabled;
  const pack = paths === undefined ? undefined : { range: range.git, paths };
  let metrics: LineageMetrics | undefined;
  try {
    metrics = collectMetrics(range.git);
  } catch (error) {
    return unavailable(
      `lineage metrics unavailable: ${message(error)}`,
      "check that --base and --head exist in this repository",
    );
  }
  if (metrics === undefined)
    return unavailable(
      `non-utf8 path in ${range.base}...${range.head}`,
      "rename the path to valid UTF-8 or review without lineage",
    );
  try {
    if (request.stateDb === undefined)
      return readDerivedLineage(request, metrics, paths, carryRule, (db) =>
        infer(request, db, metrics, pack),
      );
    const stateDb = realpathSync.native(request.stateDb, { encoding: "buffer" }).toString();
    // A lossy UTF-8 decode (of argv or of the real path) always yields U+FFFD and names another file.
    if (`${request.stateDb}${stateDb}`.includes("\uFFFD"))
      return unavailable("--state-db is not valid UTF-8", "move the state store to a UTF-8 path");
    return infer(request, stateDb, metrics, pack);
  } catch (error) {
    if (request.stateDb === undefined) {
      const { cause, action } = classifyLineageOpenError(error);
      return unavailable(cause, action);
    }
    return unavailable(`state store unreadable: ${message(error)}`, storeAction);
  }
}

/** One report line from text that argv, Git or the state store supplied: controls escaped, and
 * at most 2000 printed characters (then "…"), never cutting an escape. */
export function printable(line: string): string {
  let printed = "";
  for (const char of line) {
    const shown = control.test(char) ? `\\u{${char.codePointAt(0)?.toString(16)}}` : char;
    if (printed.length + shown.length > 2000) return `${printed}…`;
    printed += shown;
  }
  return printed;
}

export function formatLineage(section: LineageSection): string[] {
  if (section.status === "unavailable")
    return [printable(`Lineage unavailable: ${section.reason}; action: ${section.action}`)];
  const { parentPrRef, parentProdLoc, metrics } = section;
  const parent = parentPrRef === null ? "" : ` (parent ${parentPrRef}, ${parentProdLoc} LOC)`;
  const ratchet = section.scopeRatchet ? " with the Scope Ratchet" : "";
  const carry = carryLines(section.carry);
  const summary = `Lineage ${section.lineageId}: depth ${section.depth}, epoch ${section.epoch}, ${metrics.prodLoc} production LOC, ${metrics.effectiveLoc} effective LOC${parent}; first round v${section.version} r${section.round}${ratchet}.`;
  if (section.convergence === null) return [summary, ...carry].map(printable);
  const { action, reason } = section.convergence;
  const split = `Lineage split required: ${action} (${reason}); action: split the production change into smaller PRs before review`;
  const groups = (section.split?.groups ?? []).map(
    ({ prefix, files }) =>
      `Split group ${prefix}: ${plural(files.length, "file")} (${files.join(", ")})`,
  );
  const leftOut = (section.split?.leftOut ?? []).map(
    (left) => `Split groups leave out ${plural(left.files, "file")}: ${left.reason}`,
  );
  return [summary, ...carry, split, ...groups, ...leftOut].map(printable);
}

function carryLines(carry: LineageCarry | null): string[] {
  if (carry === null) return [];
  if (carry.status === "unavailable")
    return [`Lineage carry unavailable: ${carry.reason}; action: ${carry.action}`];
  const total = carry.certified.length;
  const certified = `Lineage carry: ${plural(total, "certified file")} from earlier reviews; the pack collapses all but high-risk ones`;
  return [
    ...(total === 0 ? [] : [certified]),
    ...carry.leftOut.map(
      (left) => `Lineage carry leaves out ${plural(left.files, "file")}: ${left.reason}`,
    ),
  ];
}
