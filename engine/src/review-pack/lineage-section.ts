// Read-only, fail-open PR lineage for review-pack: Git metrics, inference, guard and budget event.
import { Buffer } from "node:buffer";
import { closeSync, constants, openSync, readSync, realpathSync, statSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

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
  type LineageInference,
} from "../state-store/entry.ts";
import { hermeticRange } from "./hermetic-git.ts";

export type LineageRequest = {
  readonly repo: string;
  readonly prRef: string;
  readonly linkedIssues: readonly string[];
  readonly stateDb?: string;
};

type LineageMetrics = NonNullable<ReturnType<typeof collectMetrics>>;

export type LineageSection =
  | { readonly status: "unavailable"; readonly reason: string; readonly action: string }
  | (Omit<LineageInference, "parent"> & {
      readonly status: "inferred";
      readonly parentPrRef: string | null;
      readonly parentProdLoc: number | null;
      readonly metrics: LineageMetrics;
      readonly guard: LineageGuardResult;
      readonly convergence: ConvergenceDecision | null;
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

function count(field: string): number {
  if (field === "-") return 0;
  if (!digits.test(field)) throw new Error("malformed git diff --numstat output");
  return Number(field);
}

/** Port of `collect_lineage_metrics` over the pack's own `base...head` range (hermetic numstat). */
function collectMetrics(base: string, head: string) {
  const numstat = hermeticRange(base, head).numstat();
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

// SQLite's read-only mode still writes -wal and -shm. With no WAL frames the main file holds every
// commit (`immutable`: no locks); frames are read through the existing -shm only (`readonly_shm`).
function snapshotUrl(stateDb: string): URL {
  const frames = (statSync(`${stateDb}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0;
  // WAL mode sets header bytes 18-19 to 2. Read first: closing an fd would drop SQLite's locks.
  const header = Buffer.alloc(20);
  const fd = openSync(stateDb, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    readSync(fd, header, 0, 20, 0);
  } finally {
    closeSync(fd);
  }
  if (header[18] !== 2 || header[19] !== 2) throw new Error("State reader requires WAL mode");
  const url = pathToFileURL(stateDb);
  url.searchParams.set(frames ? "readonly_shm" : "immutable", "1");
  return url;
}

// `stateDb` comes from realpath(3): absolute, symlinks resolved before "..", and only then a URI.
function infer(request: LineageRequest, stateDb: string, metrics: LineageMetrics): LineageSection {
  const stat = statSync(stateDb, { bigint: true });
  if (!stat.isFile())
    return unavailable("state-db is not a regular file", "pass a SQLite file as --state-db");
  const url = snapshotUrl(stateDb);
  const reader = openStateReader(url);
  let section: LineageSection;
  try {
    const prodLoc = metrics.effectiveLoc;
    const { parent, ...inference } = inferLineage(reader, { ...request, ...metrics, prodLoc });
    const parentProdLoc = parent?.prodLoc;
    const guard = evaluateLineageGuard({
      depth: inference.depth,
      prodLoc,
      ...(parentProdLoc === undefined ? {} : { parentProdLoc }),
    });
    section = {
      status: "inferred",
      ...inference,
      parentPrRef: parent?.prRef ?? null,
      parentProdLoc: parentProdLoc ?? null,
      metrics,
      guard,
      convergence: guard.allow ? null : evaluateConvergence(monolithProbe),
    };
  } finally {
    reader.close();
  }
  // An `immutable` read takes no lock: any write to the main file meanwhile (a checkpoint) voids it.
  return url.searchParams.has("immutable") &&
    statSync(stateDb, { bigint: true }).ctimeNs !== stat.ctimeNs
    ? unavailable("the state store changed during the read", "rerun review-pack")
    : section;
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
  const degraded = Object.entries(degradedEnv).find(([name, value]) => process.env[name] === value);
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
    const stateDb = realpathSync.native(request.stateDb, { encoding: "buffer" }).toString();
    // A lossy UTF-8 decode (of argv or of the real path) always yields U+FFFD and names another file.
    if (`${request.stateDb}${stateDb}`.includes("\uFFFD"))
      return unavailable("--state-db is not valid UTF-8", "move the state store to a UTF-8 path");
    return infer(request, stateDb, metrics);
  } catch (error) {
    return unavailable(
      `state store unreadable: ${message(error)}`,
      "check --state-db PATH or let the daemon create the state store",
    );
  }
}

/** One report line from text that argv, Git or the state store supplied: controls escaped, bounded. */
export function printable(line: string): string {
  const chars = Array.from(line.slice(0, 2000), (char) =>
    control.test(char) ? `\\u{${char.codePointAt(0)?.toString(16)}}` : char,
  );
  return `${chars.join("")}${line.length > 2000 ? "…" : ""}`;
}

export function formatLineage(section: LineageSection): string[] {
  if (section.status === "unavailable")
    return [printable(`Lineage unavailable: ${section.reason}; action: ${section.action}`)];
  const { parentPrRef, parentProdLoc, metrics } = section;
  const parent = parentPrRef === null ? "" : ` (parent ${parentPrRef}, ${parentProdLoc} LOC)`;
  const summary = `Lineage ${section.lineageId}: depth ${section.depth}, epoch ${section.epoch}, ${metrics.prodLoc} production LOC, ${metrics.effectiveLoc} effective LOC${parent}.`;
  if (section.convergence === null) return [printable(summary)];
  const { action, reason } = section.convergence;
  const split = `Lineage split required: ${action} (${reason}); action: split the production change into smaller PRs before review`;
  return [summary, split].map(printable);
}
