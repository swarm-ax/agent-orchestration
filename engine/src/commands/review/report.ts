// Reviewer report headers for `review-round --from-report`: review_report_result in
// orch_review_report.py, _review_finding_counts in orch_review_identity_reporting.py and parse_items
// in orch_review_adjudicate.py. Pure; the CLI layer prints the example and the action.

import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { readRegularFile } from "../../regular-file.ts";
import {
  Defer,
  expandUser,
  isAscii,
  pyInt,
  pySplit,
  safe,
  textLines,
  Unreadable,
} from "./report-text.ts";

export const REVIEW_RESULTS = ["clean", "findings", "regression", "design-gap"] as const;
export const REVIEW_BLOCKING_CLASSES = ["regression-vs-base", "security", "data-loss"] as const;
export const REVIEW_CAP_BLOCKING_CLASSES = [
  ...REVIEW_BLOCKING_CLASSES,
  "false-pass",
  "hang",
  "ci-fail",
] as const;
export const REVIEW_NONBLOCKING_CLASSES = ["follow-up", "accepted-risk"] as const;
export const REVIEW_FINDING_CLASSES = [
  ...REVIEW_BLOCKING_CLASSES,
  ...REVIEW_NONBLOCKING_CLASSES,
  "false-pass",
  "hang",
  "ci-fail",
  "other",
] as const;
export type ReviewResult = (typeof REVIEW_RESULTS)[number];
/** Class counts in the order Python inserted them (the recorded `finding_classes`). */
export type FindingCounts = Record<string, number>;
export interface ReportItem {
  finding_id: string;
  original_class: string;
  original_reach: string;
}
export type ReportOutcome =
  | {
      kind: "report";
      result: ReviewResult;
      counts: FindingCounts;
      unexecuted: string[];
      items: ReportItem[];
      advisories: string[];
    }
  | {
      kind: "invalid";
      blocking: boolean;
      message: string;
      example: [string, string];
      advisories: string[];
    }
  | { kind: "defer"; reason: string };
export type CountsOutcome =
  | { kind: "counts"; counts: FindingCounts }
  | { kind: "invalid"; message: string }
  | { kind: "defer"; reason: string };

type ErrorKind = "format" | "blocking" | "missing";
class ReportError extends Error {
  readonly kind: ErrorKind;
  constructor(message: string, kind: ErrorKind = "format") {
    super(message);
    this.kind = kind;
  }
}

const HEADERS = ["VERDICT", "FINDINGS", "ITEMS", "UNEXECUTED"];
const SEVERITIES = ["blocking", "important", "nit"];
const DECIMAL = pythonRegex(String.raw`^[0-9]+\Z`);
const ITEM = pythonRegex(
  String.raw`^([A-Za-z0-9][A-Za-z0-9_.-]*):([a-z-]+)(?::(real|ci|contrived))?\Z`,
);
const UNREADABLE = "pass a readable UTF-8 review file with --from-report";
const CLASS_HELP = `pass --finding-class CLASS or CLASS=COUNT (${REVIEW_FINDING_CLASSES.join(", ")})`;
const SEVERITY_HELP = "use FINDINGS: blocking=N important=N nit=N with non-negative counts";
const ADVISORY =
  "advisory: severity counts are not added to classes; verify every important finding and edit FINDINGS: CLASS=COUNT to include it";
const FINDING_CLASS_SET = new Set<string>();
for (const kind of REVIEW_FINDING_CLASSES) FINDING_CLASS_SET.add(kind);
const NONBLOCKING_SET = new Set<string>();
for (const kind of REVIEW_NONBLOCKING_CLASSES) NONBLOCKING_SET.add(kind);
const RESULT_SET = new Set<string>();
for (const kind of REVIEW_RESULTS) RESULT_SET.add(kind);
const has = (set: ReadonlySet<string>, value: string | undefined): boolean =>
  value !== undefined && set.has(value);
const count = (counts: FindingCounts, kind: string): number =>
  Object.hasOwn(counts, kind) ? (counts[kind] ?? 0) : 0;

/** `--finding-class` values: CLASS or CLASS=COUNT, summed per class. */
export function findingCounts(values: readonly string[]): CountsOutcome {
  try {
    return { kind: "counts", counts: classCounts(values) };
  } catch (error) {
    if (error instanceof ReportError) return { kind: "invalid", message: error.message };
    if (error instanceof Defer) return { kind: "defer", reason: error.message };
    throw error;
  }
}

function classCounts(values: readonly string[]): FindingCounts {
  const counts: FindingCounts = {};
  let deferred: Defer | undefined;
  for (const value of values) {
    const at = value.indexOf("=");
    const kind = at < 0 ? value : value.slice(0, at);
    if (!has(FINDING_CLASS_SET, kind)) throw new ReportError(CLASS_HELP);
    try {
      const n = at < 0 ? 1 : pyInt(value.slice(at + 1));
      if (n === undefined || n < 1) throw new ReportError(CLASS_HELP);
      counts[kind] = safe(count(counts, kind) + n);
    } catch (error) {
      // Every invalid entry raises the same message, so a later one still decides the outcome.
      if (!(error instanceof Defer)) throw error;
      deferred = error;
    }
  }
  if (deferred) throw deferred;
  return counts;
}

/** `valid_unexecuted`; undefined when only Python's `str.isprintable` tables could decide. */
export function validUnexecuted(items: unknown): boolean | undefined {
  if (!Array.isArray(items) || items.length === 0 || new Set(items).size !== items.length)
    return false;
  let ascii = true;
  for (const item of items) {
    if (typeof item !== "string" || item === "" || item !== strip(item) || item.includes(","))
      return false;
    for (const char of item) {
      const code = char.codePointAt(0) ?? 0;
      if (code < 0x20 || code === 0x7f) return false;
      ascii &&= code < 0x7f;
    }
  }
  return ascii ? true : undefined;
}

function readHeaders(bytes: Uint8Array, headers: Map<string, string>): void {
  try {
    for (const line of textLines(bytes)) {
      const colon = line.indexOf(":");
      const key = colon < 0 ? line : line.slice(0, colon);
      const first = pySplit(key)[0];
      if (first === "ITEMS" && (colon < 0 || key !== "ITEMS"))
        throw new ReportError("use ITEMS: F1:class[:reach] at the start of a line");
      if (first === "UNEXECUTED" && (colon < 0 || key !== "UNEXECUTED"))
        throw new ReportError("use UNEXECUTED: item, item at the start of a line");
      if (!HEADERS.includes(key)) continue;
      if (headers.has(key)) throw new ReportError(`use one ${key}: line in --from-report`);
      headers.set(key, colon < 0 ? "" : strip(line.slice(colon + 1)));
    }
  } catch (error) {
    throw error instanceof Unreadable ? new ReportError(UNREADABLE) : error;
  }
}

/** Splits FINDINGS tokens into severity counts and class entries (zero class counts drop out). */
function splitFindings(tokens: readonly string[]): {
  classes: string[];
  severity: Map<string, number>;
} {
  const classes: string[] = [];
  const severity = new Map<string, number>();
  let deferred = false;
  for (const token of tokens) {
    const at = token.indexOf("=");
    const kind = at < 0 ? token : token.slice(0, at);
    const number = at < 0 ? "" : token.slice(at + 1);
    if (SEVERITIES.includes(kind)) {
      if (at < 0 || severity.has(kind)) throw new ReportError(SEVERITY_HELP);
      severity.set(kind, 0);
      // str.isdecimal() accepts every Unicode digit; any later severity error still decides.
      if (!isAscii(number)) deferred = true;
      else if (!DECIMAL.test(number)) throw new ReportError(SEVERITY_HELP);
      else severity.set(kind, safe(Number(number)));
    } else if (!(at >= 0 && number === "0" && has(FINDING_CLASS_SET, kind))) classes.push(token);
  }
  if (deferred) throw new Defer("non-ASCII severity count");
  return { classes, severity };
}

function requireBlockingClasses(result: string, counts: FindingCounts, blocking: number): void {
  const classified = REVIEW_CAP_BLOCKING_CLASSES.filter((kind) => Object.hasOwn(counts, kind));
  if (blocking > classified.reduce((sum, kind) => sum + count(counts, kind), 0)) {
    const verdict = result === "clean" ? "use VERDICT: findings and " : "";
    throw new ReportError(
      `hold review recording: FINDINGS: blocking=${blocking} needs a blocking class for each finding; ${verdict}keep blocking=${blocking} and add the matching CLASS=COUNT entries from ${REVIEW_CAP_BLOCKING_CLASSES.join(", ")}`,
      "blocking",
    );
  }
  if (result === "clean" && classified.length > 0) {
    const findings = classified.map((kind) => `${kind}=${count(counts, kind)}`).join(" ");
    throw new ReportError(
      `hold review recording: VERDICT: clean conflicts with blocking FINDINGS: ${findings}; correct the report to VERDICT: findings`,
      "blocking",
    );
  }
}

/** `parse_items`: each ITEMS entry once, and as many entries per class as FINDINGS counts. */
function parseItems(value: string, counts: FindingCounts): ReportItem[] {
  const items: ReportItem[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const token of pySplit(value)) {
    const match = ITEM.exec(token);
    const [, id = "", kind = "", reach = "real"] = match ?? [];
    if (!match || !has(FINDING_CLASS_SET, kind)) {
      errors.push(`invalid ${token}`);
      continue;
    }
    if (seen.has(id)) errors.push(`duplicate ${id}`);
    seen.add(id);
    items.push({ finding_id: id, original_class: kind, original_reach: reach });
  }
  for (const kind of REVIEW_FINDING_CLASSES) {
    const actual = items.filter((item) => item.original_class === kind).length;
    if (actual !== count(counts, kind))
      errors.push(`${kind}=${actual} expected ${count(counts, kind)}`);
  }
  if (errors.length > 0)
    throw new ReportError(`correct ITEMS: F1:class[:reach] in --from-report: ${errors.join(", ")}`);
  return items;
}

/** Severity counts stand in for classes only when FINDINGS names none. */
function fallbackCounts(
  counts: FindingCounts,
  severity: Map<string, number>,
  advisories: string[],
) {
  const important = severity.get("important") ?? 0;
  if (Object.keys(counts).length > 0) {
    if (important) advisories.push(ADVISORY);
    return counts;
  }
  const fallback: [string, number][] = [
    ["other", important],
    ["follow-up", severity.get("nit") ?? 0],
  ];
  return Object.fromEntries(fallback.filter(([, n]) => n > 0));
}

function unexecutedItems(value: string | undefined): string[] {
  if (value === undefined) return [];
  const items = value.split(",").map(strip);
  const valid = validUnexecuted(items);
  if (valid === undefined) throw new Defer("non-ASCII UNEXECUTED item");
  if (!valid) throw new ReportError("list distinct, nonempty item names in UNEXECUTED: item, item");
  return items;
}

function parseHeaders(bytes: Uint8Array, headers: Map<string, string>, advisories: string[]) {
  readHeaders(bytes, headers);
  const result = headers.get("VERDICT");
  if (result === undefined || !has(RESULT_SET, result))
    throw new ReportError(`use VERDICT: ${REVIEW_RESULTS.join("|")} in --from-report`);
  const findings = headers.get("FINDINGS") ?? "";
  // No non-ASCII character casefolds into "none".
  const zero = findings === "" || (isAscii(findings) && findings.toLowerCase() === "none");
  const { classes, severity } = splitFindings(zero ? [] : pySplit(findings));
  const classified = classCounts(classes);
  requireBlockingClasses(result, classified, severity.get("blocking") ?? 0);
  const counts = fallbackCounts(classified, severity, advisories);
  const items = headers.has("ITEMS") ? parseItems(headers.get("ITEMS") ?? "", counts) : [];
  if (result === "clean" && Object.keys(counts).some((kind) => !has(NONBLOCKING_SET, kind)))
    throw new ReportError(
      `use FINDINGS: with only ${REVIEW_NONBLOCKING_CLASSES.join(" or ")} for VERDICT: clean`,
    );
  const explicitZero = result !== "clean" && headers.has("FINDINGS") && zero;
  if (Object.keys(counts).length === 0 && (result === "findings" || explicitZero))
    throw new ReportError(`include FINDINGS: CLASS=COUNT ... for VERDICT: ${result}`, "missing");
  const unexecuted = unexecutedItems(headers.get("UNEXECUTED"));
  return { result: result as ReviewResult, counts, unexecuted, items };
}

function invalid(
  error: ReportError,
  verdict: string | undefined,
  advisories: string[],
): ReportOutcome {
  const blocking = error.kind === "blocking";
  const parsed = has(RESULT_SET, verdict) && !(blocking && verdict === "clean");
  const result = parsed && verdict !== undefined ? verdict : "findings";
  const positive = blocking || error.kind === "missing" || result === "findings";
  const findings = REVIEW_FINDING_CLASSES.map(
    (kind) => `${kind}=${Number(positive && kind === REVIEW_CAP_BLOCKING_CLASSES[0])}`,
  );
  const example: [string, string] = [`VERDICT: ${result}`, `FINDINGS: ${findings.join(" ")}`];
  const message =
    error.kind === "missing"
      ? `${error.message}; use actual counts in ${example[1]}`
      : error.message;
  return { kind: "invalid", blocking, message, example, advisories };
}

/** `review_report_result` on the bytes of a report file. */
export function parseReviewReport(bytes: Uint8Array): ReportOutcome {
  const headers = new Map<string, string>();
  const advisories: string[] = [];
  try {
    return { kind: "report", ...parseHeaders(bytes, headers, advisories), advisories };
  } catch (error) {
    if (error instanceof Defer) return { kind: "defer", reason: error.message };
    if (!(error instanceof ReportError)) throw error;
    return invalid(error, headers.get("VERDICT"), advisories);
  }
}

/** `review_report_result(path, ...)`: `~` expands from `home` (HOME) like os.path.expanduser. */
export function readReviewReport(path: string, home: string | undefined): ReportOutcome {
  let bytes: Buffer;
  try {
    bytes = readRegularFile(expandUser(path, home));
  } catch (error) {
    if (error instanceof Defer) return { kind: "defer", reason: error.message };
    return invalid(new ReportError(UNREADABLE), undefined, []);
  }
  return parseReviewReport(bytes);
}
