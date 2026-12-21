// Read-only, fail-open PR lineage for review-pack: Git metrics, inference, guard and budget event.
import { Buffer } from "node:buffer";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";

import { runGit, spawnExec } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  evaluateConvergence,
  type ConvergenceDecision,
  type ConvergenceInput,
} from "../review-budget/entry.ts";
import {
  evaluateLineageGuard,
  inferLineage,
  isStandardGeneratedFile,
  openStateReader,
  type LineageGuardResult,
} from "../state-store/entry.ts";

export type LineageRequest = {
  readonly repo: string;
  readonly prRef: string;
  readonly linkedIssues: readonly string[];
  readonly stateDb?: string;
};

type LineageMetrics = {
  readonly prodFiles: readonly string[];
  readonly allFiles: readonly string[];
  readonly prodLoc: number;
  readonly effectiveLoc: number;
};

export type LineageSection =
  | { readonly status: "unavailable"; readonly reason: string; readonly action: string }
  | {
      readonly status: "inferred";
      readonly lineageId: string;
      readonly depth: number;
      readonly epoch: number;
      readonly parentPrRef: string | null;
      readonly parentProdLoc: number | null;
      readonly similarity: number;
      readonly sharedIssues: readonly string[];
      readonly resetBySimplification: boolean;
      readonly metrics: LineageMetrics;
      readonly guard: LineageGuardResult;
      readonly convergence: ConvergenceDecision | null;
    };

// Mirrors orch_review_lineage._NON_PROD_PATH_RE and its 10 s Git timeout.
const nonProdPath = pythonRegex(
  String.raw`(?:^|/)(?:docs?|tests?|__tests__|specs?)(?:/|$)|(?:^|/)test_[^/]*\.py$|(?:_test|\.(?:test|spec))\.[^/]+$|\.(?:md|rst|txt)$`,
  "i",
);
const digits = pythonRegex(String.raw`^[0-9]+\Z`);
const gitTimeoutMs = 10_000;
// Pins the Git settings that change numstat counts (diff.relative, diff.renames, diff.algorithm,
// diff.ignoreSubmodules, submodule.*.ignore, core.bigFileThreshold); ext-diff, textconv and color
// are defensive. Count-neutral: -z never quotes paths; context, prefixes, indent heuristic and
// orderFile only shape patches. Binary files follow gitattributes, as in Python.
const numstatArgs = `--no-replace-objects -c core.bigFileThreshold=512m diff --numstat -z
  --no-relative --no-renames --ignore-submodules=none --diff-algorithm=myers
  --no-ext-diff --no-textconv --no-color`.split(pythonRegex(String.raw`\s+`));
// Same switches as orch_review_lineage.is_degraded().
const degradedModes = [
  ["AO_NO_DAEMON", "1"],
  ["AO_ENGINE", "python"],
] as const;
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
const byCodePoint = (left: string, right: string) =>
  Buffer.compare(Buffer.from(left), Buffer.from(right));

function count(field: string): number {
  if (field === "-") return 0;
  if (!digits.test(field)) throw new Error("malformed git diff --numstat output");
  return Number(field);
}

/** Port of `collect_lineage_metrics` over the pack's own `base...head` range. */
function collectMetrics(base: string, head: string): LineageMetrics | undefined {
  const range = `${base}...${head}`;
  const result = runGit(spawnExec, [...numstatArgs, range, "--"], {
    cwd: process.cwd(),
    env: process.env,
    timeoutMs: gitTimeoutMs,
  });
  if (result.code !== 0) throw new Error(`cannot compute lineage diff for ${range}`);
  const loc = new Map<string, number>();
  const output = Buffer.from(result.stdoutBytes).toString("utf8");
  // A non-UTF-8 path would decode to U+FFFD and merge distinct identities.
  if (Buffer.compare(Buffer.from(output), result.stdoutBytes) !== 0) return undefined;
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
  const all = [...loc.keys()].sort(byCodePoint);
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

// `stateDb` is absolute (never a `file:` URI or `:memory:`) and is stat-ed before it is opened.
function infer(request: LineageRequest, stateDb: string, metrics: LineageMetrics): LineageSection {
  if (statSync(stateDb, { throwIfNoEntry: false })?.isFile() === false)
    return unavailable("state-db is not a regular file", "pass a SQLite file as --state-db");
  const reader = openStateReader(stateDb);
  try {
    const inference = inferLineage(reader, {
      repo: request.repo,
      prRef: request.prRef,
      prodFiles: metrics.prodFiles,
      allFiles: metrics.allFiles,
      prodLoc: metrics.effectiveLoc,
      linkedIssues: request.linkedIssues,
    });
    const parentProdLoc = inference.parent?.prodLoc;
    const guard = evaluateLineageGuard({
      depth: inference.depth,
      prodLoc: metrics.effectiveLoc,
      ...(parentProdLoc === undefined ? {} : { parentProdLoc }),
    });
    return {
      status: "inferred",
      lineageId: inference.lineageId,
      depth: inference.depth,
      epoch: inference.epoch,
      parentPrRef: inference.parent?.prRef ?? null,
      parentProdLoc: parentProdLoc ?? null,
      similarity: inference.similarity,
      sharedIssues: inference.sharedIssues,
      resetBySimplification: inference.resetBySimplification,
      metrics,
      guard,
      convergence: guard.allow ? null : evaluateConvergence(monolithProbe),
    };
  } finally {
    reader.close();
  }
}

export function readLineage(
  request: LineageRequest | undefined,
  range: { readonly base: string; readonly head: string } | undefined,
): LineageSection | undefined {
  if (request === undefined) return undefined;
  if (range === undefined)
    return unavailable(
      "lineage needs a Git range, not a --diff file",
      "rerun with --base SHA --head SHA",
    );
  const degraded = degradedModes.find(([name, value]) => process.env[name] === value);
  if (degraded !== undefined)
    return unavailable(
      `degraded mode (${degraded.join("=")}) skips state-store reads`,
      `unset ${degraded[0]} to read the state store`,
    );
  if (request.stateDb === undefined) return unavailable("no state store", "pass --state-db PATH");
  let metrics: LineageMetrics | undefined;
  try {
    metrics = collectMetrics(range.base, range.head);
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
    return infer(request, resolve(request.stateDb), metrics);
  } catch (error) {
    return unavailable(
      `state store unreadable: ${message(error)}`,
      "check --state-db PATH or let the daemon create the state store",
    );
  }
}

export function formatLineage(section: LineageSection): string {
  if (section.status === "unavailable")
    return `Lineage unavailable: ${section.reason}; action: ${section.action}`;
  const parent =
    section.parentPrRef === null
      ? ""
      : ` (parent ${section.parentPrRef}, ${section.parentProdLoc} LOC)`;
  const { prodLoc, effectiveLoc } = section.metrics;
  const summary = `Lineage ${section.lineageId}: depth ${section.depth}, epoch ${section.epoch}, ${prodLoc} production LOC, ${effectiveLoc} effective LOC${parent}.`;
  if (section.convergence === null) return summary;
  const { action, reason } = section.convergence;
  return `${summary}\nLineage split required: ${action} (${reason}); action: split the production change into smaller PRs before review`;
}
