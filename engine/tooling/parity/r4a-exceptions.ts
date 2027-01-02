// Narrow, verifiable parity exception rules declared in `deliberate-diffs.json` for CRA R4a
// controls 4b & 4c (#3391 review-round short-ref, #618 finding paths, #618 narrow dead ref_shadow
// telemetry, #617 best-effort `lineage:` stderr). Every rule pins the Python oracle (streams, rows,
// writes, aux files, and forge calls) and rejects altered oracle lines, extra writes, or impossible telemetry.
import { isDeepStrictEqual as eq } from "node:util";

import { normalizedAntibodyPath } from "../../src/brief-paths.ts";
import { LINEAGE_ACTIONS } from "../../src/state-store/entry.ts";

export const REVIEW_ROUND_SHORT_REF_ID = "D-3391-review-round-short-ref";
export const FINDING_PATHS_ID = "D-618-finding-paths";
export const REF_SHADOW_TELEMETRY_ID = "D-618-ref-shadow-dead-telemetry";
export const LINEAGE_STDERR_ID = "D-617-lineage-stderr";
export const CERTIFIED_BLOBS_WARNING_ID = "D-certified-blobs-warning";

export type JsonRow = Readonly<Record<string, unknown>>;
type Effects = {
  readonly writes: readonly string[];
  readonly files?: Readonly<Record<string, string>>;
  readonly forge?: string;
};
type OracleReply = Effects & {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
};
type RunSnapshot = OracleReply & { readonly rows: readonly JsonRow[] };
type BaseDiff = {
  readonly python: RunSnapshot;
  readonly engine: RunSnapshot;
  readonly oracle: OracleReply;
};
type ShadowMark = { readonly reader: string; readonly current: string; readonly shadow: string };
type LineageCond =
  | { readonly kind: "none" }
  | { readonly kind: "v1-disabled"; readonly cause: string }
  | { readonly kind: "v1-failure"; readonly cause: string; readonly action?: string }
  | { readonly kind: "redesign-close-failed"; readonly cause: string; readonly action?: string }
  | { readonly kind: "redesign-close-skipped" }
  | { readonly kind: "ignored-host-store" };

export type ReviewRoundShortRefDifference = Omit<BaseDiff, "oracle"> & {
  readonly oracle: OracleReply & { readonly appendedRows: readonly JsonRow[] };
  readonly expectedRepair: string;
};
export type FindingPathsDifference = BaseDiff & { readonly expectedPaths: readonly string[] };
export type RefShadowTelemetryDifference = BaseDiff & { readonly retainedHold: boolean };
export type LineageStderrDifference = BaseDiff & { readonly conditions: readonly LineageCond[] };
export type CertifiedBlobsWarningDifference = BaseDiff & { readonly cause: string };

const setOf = (s: string) => new Set(s.split("|"));
const BLOCKING = setOf("regression-vs-base|security|data-loss|false-pass|hang");
const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const SHADOW_READERS = setOf(
  "attempt|author|binding|cap|cap-update|checkout|dispatch|exception|moved|peers|review-round|scope|selected-review|self-review",
);
const SHADOW_ADV_RE =
  /^advisory: [^\n]+ \(([a-z-]+)\) current=(same|distinct) shadow=(same|distinct|unresolved)$/u;
const A = LINEAGE_ACTIONS;
const pair = (cause: string, action?: string) => JSON.stringify([cause, action ?? null]);
const V1_DISABLED = setOf(
  "AO_NO_DAEMON=1 turns lineage off|AO_ENGINE=python turns lineage off|no state store is configured|lineage is off",
);
const OPEN_ACT = [
  pair("derived state store directory is not private", A.unsafeDir),
  pair("the state store is locked", A.locked),
  pair("the state store predates the v4 lineage tables", A.outdated),
  pair("the state store cannot be opened", A.unreadable),
  pair("the state store cannot be opened", A.checkpoint),
  pair("the state store has a newer or unknown schema", A.unsupported),
];
const NO_ACT =
  "the state store cannot be opened|the state store has a newer or unknown schema|the state store predates the lineage tables|the state store failed|the git range failed|a changed path is not UTF-8";
const failPairs = (s: string) => new Set([...OPEN_ACT, ...s.split("|").map((c) => pair(c))]);
const V1_FAIL = failPairs(NO_ACT + "|the round has no range");
const REDESIGN_FAIL = failPairs(
  NO_ACT + "|the state store read failed|the state store write failed|the clock failed",
);
const HOLD_RE = /^action: hold review-round; .*nothing was written;.*orch\.py review-round /u;
const URL_REF_ADVISORY = "advisory: removed URL credentials or forge query/fragment from --ref\n";
const STANDS = "; the round stands, and the redesign starts without this PR's lineage";
const LINEAGE_CLOSED =
  "lineage: redesign close skipped (the PR's lineage already closed at another head); the redesign builds on that closing";
const LINEAGE_IGNORED_HOST =
  "lineage: ignoring host AO_DAEMON_STATE_STORE for isolated profile; action: unset AO_DAEMON_STATE_STORE or point it at an isolated path";
const CERTIFIED_BLOBS_REPAIR =
  "the round stands and its blobs stay uncertified; check or rebuild the state store, and a later clean round certifies them";
const CERTIFIED_BLOBS_CAUSES = setOf(
  "the git range failed|the round's reviews could not be read|the state store cannot be opened|the state store write failed|the state store has a newer or unknown schema|the state store is locked|the state store predates the lineage tables|the state store failed|the clock failed|a changed path is not UTF-8|lineage is off",
);

const isObj = (v: unknown): v is JsonRow =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const hasRef = (r: JsonRow): boolean => typeof r.ref === "string" && r.ref !== "";
const sameEffects = (a: Effects, b: Effects): boolean =>
  eq([...a.writes].sort(), [...b.writes].sort()) &&
  eq(a.files ?? {}, b.files ?? {}) &&
  (a.forge ?? "") === (b.forge ?? "");
const sameOracle = (r: RunSnapshot, o: OracleReply): boolean =>
  r.exit === o.exit && r.stdout === o.stdout && r.stderr === o.stderr && sameEffects(r, o);
const sameHead = (py: RunSnapshot, ts: RunSnapshot, o: OracleReply): boolean =>
  sameOracle(py, o) && sameEffects(ts, o) && ts.exit === py.exit;
const isUnverified = (v: unknown): boolean =>
  isObj(v) && (v.kind === "unverified" || v.external === "unverified");
const hasBlocking = (v: unknown): boolean =>
  isObj(v) &&
  Object.entries(v).some(
    ([k, c]) => BLOCKING.has(k) && typeof c === "number" && Number.isFinite(c) && c > 0,
  );
const validPaths = (ps: readonly string[]): boolean =>
  ps.length > 0 &&
  ps.length <= 64 &&
  ps.every(
    (p, i) => p !== "" && normalizedAntibodyPath(p) === p && (i === 0 || (ps[i - 1] ?? "") < p),
  );
const fullOid = (v: unknown): boolean => typeof v === "string" && FULL_OID.test(v);
const isSuppressible = (m: ShadowMark): boolean =>
  m.current === "same" && m.shadow === "unresolved";
const isPrefix = (a: readonly ShadowMark[], b: readonly ShadowMark[]): boolean =>
  a.length <= b.length && a.every((m, i) => eq(m, b[i]));

function parseShadowMark(v: unknown): ShadowMark | undefined {
  if (!isObj(v) || !eq(Object.keys(v).sort(), ["current", "reader", "shadow"])) return undefined;
  const { reader, current, shadow } = v;
  const ok =
    typeof reader === "string" &&
    SHADOW_READERS.has(reader) &&
    (current === "same" || current === "distinct") &&
    (shadow === "same" || shadow === "distinct" || shadow === "unresolved") &&
    current !== shadow;
  return ok ? { reader, current, shadow } : undefined;
}

function parseShadowArray(v: unknown): ShadowMark[] | undefined {
  if (!Array.isArray(v) || v.length === 0) return undefined;
  const [marks, seen] = [[] as ShadowMark[], new Set<string>()];
  for (const item of v) {
    const m = parseShadowMark(item);
    const k = m === undefined ? "" : `${m.reader}\0${m.current}\0${m.shadow}`;
    if (m === undefined || seen.has(k)) return undefined;
    seen.add(k);
    marks.push(m);
  }
  return marks;
}

function parseShadowAdvisory(line: string): ShadowMark | undefined {
  const m = SHADOW_ADV_RE.exec(line);
  if (m === null) return undefined;
  const [, reader = "", current = "", shadow = ""] = m;
  return SHADOW_READERS.has(reader) && current !== shadow ? { reader, current, shadow } : undefined;
}

/** D-3391-review-round-short-ref: Python writes an unverified review row (exit 0); engine holds
 *  (exit 3) with exact repair and zero writes/files/forge effects. */
export function isReviewRoundShortRefException(d: ReviewRoundShortRefDifference): boolean {
  const { python: py, engine: ts, oracle: o, expectedRepair: rep } = d;
  const pyOk = o.exit === 0 && (o.stderr === "" || o.stderr === URL_REF_ADVISORY);
  if (!pyOk || !sameOracle(py, o) || !eq(py.rows, o.appendedRows)) return false;
  const unv = o.appendedRows.some(
    (r) =>
      (r.event === "review-round" || r.event === "self-review") && isUnverified(r.ref_identity),
  );
  return (
    unv &&
    HOLD_RE.test(rep) &&
    ts.exit === 3 &&
    ts.stderr === "" &&
    ts.stdout === rep + "\n" &&
    ts.rows.length === 0 &&
    sameEffects(ts, { writes: [] })
  );
}

const isAddedPaths = (py: JsonRow, ts: JsonRow, want: readonly string[]): boolean => {
  if (
    Object.hasOwn(py, "paths") ||
    py.event !== "review-round" ||
    py.result === "clean" ||
    !hasBlocking(py.finding_classes) ||
    !fullOid(py.base) ||
    !fullOid(py.head) ||
    !eq(ts.paths, want)
  )
    return false;
  const { paths: _paths, ...rest } = ts;
  return eq(rest, py);
};

/** D-618-finding-paths: non-clean blocking review-round rows with full SHAs gain exact bounded `paths`. */
export function isFindingPathsException(d: FindingPathsDifference): boolean {
  const { python: py, engine: ts, oracle: o, expectedPaths: want } = d;
  if (!sameOracle(py, o) || !sameOracle(ts, o) || !validPaths(want)) return false;
  if (py.rows.length !== ts.rows.length) return false;
  let matched = 0;
  for (let i = 0; i < py.rows.length; i++) {
    const [pr, tr] = [py.rows[i], ts.rows[i]];
    if (pr === undefined || tr === undefined) return false;
    if (eq(pr, tr)) continue;
    if (!isAddedPaths(pr, tr, want)) return false;
    matched++;
  }
  return matched > 0;
}

function omittedShadowAdvisory(pyOut: string, tsOut: string): ShadowMark | null | undefined {
  const [pyLines, tsLines] = [pyOut.split("\n"), tsOut.split("\n")];
  let [adv, ti] = [undefined as ShadowMark | undefined, 0];
  for (const line of pyLines) {
    if (line === tsLines[ti]) ti++;
    else {
      const parsed = adv === undefined ? parseShadowAdvisory(line) : undefined;
      if (parsed === undefined) return null;
      adv = parsed;
    }
  }
  return ti === tsLines.length ? adv : null;
}

function lastOmittedShadow(
  pyRows: readonly JsonRow[],
  tsRows: readonly JsonRow[],
): ShadowMark[] | undefined | null {
  if (pyRows.length !== tsRows.length) return null;
  let prev: ShadowMark[] | undefined;
  let omitted: ShadowMark[] | undefined;
  for (let i = 0; i < pyRows.length; i++) {
    const [pr, tr] = [pyRows[i], tsRows[i]];
    if (pr === undefined || tr === undefined) return null;
    if (eq(pr, tr)) {
      if (Object.hasOwn(pr, "ref_shadow")) {
        const kept = hasRef(pr) ? parseShadowArray(pr.ref_shadow) : undefined;
        if (kept === undefined || (prev !== undefined && !isPrefix(prev, kept))) return null;
        prev = kept;
      } else if (prev !== undefined && hasRef(pr)) return null;
      continue;
    }
    const marks =
      !hasRef(pr) || Object.hasOwn(tr, "ref_shadow") ? undefined : parseShadowArray(pr.ref_shadow);
    if (marks === undefined || (prev !== undefined && !isPrefix(prev, marks))) return null;
    const { ref_shadow: _s, ...rest } = pr;
    if (!eq(rest, tr)) return null;
    prev = omitted = marks;
  }
  return omitted;
}

/** D-618-ref-shadow-dead-telemetry: narrow absence of dead heavy-router `ref_shadow` telemetry only. */
export function isRefShadowTelemetryException(d: RefShadowTelemetryDifference): boolean {
  const { python: py, engine: ts, oracle: o, retainedHold } = d;
  if (retainedHold || !sameHead(py, ts, o) || ts.stderr !== py.stderr) return false;
  const adv = omittedShadowAdvisory(py.stdout, ts.stdout);
  const last = lastOmittedShadow(py.rows, ts.rows);
  if (adv === null || last === null) return false;
  if (adv === undefined) return last !== undefined && last.every(isSuppressible);
  if (last === undefined) return !py.rows.some(hasRef);
  const at = last.findIndex((m) => eq(m, adv));
  return at >= 0 && last.slice(0, at).every(isSuppressible);
}

const v1Line = (cause: string, act = "") =>
  ["v1", [`lineage: v1 r1 without cross-PR lineage (${cause})${act}`]] as const;

function lineageLineFor(c: LineageCond): readonly [slot: string, lines: readonly string[]] | null {
  if (c.kind === "none") return null;
  if (c.kind === "ignored-host-store") return ["host", [LINEAGE_IGNORED_HOST]];
  if (c.kind === "redesign-close-skipped") return ["redesign", [LINEAGE_CLOSED]];
  if (c.kind === "v1-disabled") return V1_DISABLED.has(c.cause) ? v1Line(c.cause) : null;
  if (c.action === "") return null;
  const act = c.action === undefined ? "" : `; action: ${c.action}`;
  if (c.kind === "v1-failure")
    return V1_FAIL.has(pair(c.cause, c.action)) ? v1Line(c.cause, act) : null;
  if (!REDESIGN_FAIL.has(pair(c.cause, c.action))) return null;
  const head = `lineage: redesign close not recorded (${c.cause})`;
  const lines = c.action === undefined ? [head + STANDS] : [head + act];
  if (c.cause === "the state store is locked" && c.action === A.locked)
    lines.push(head + STANDS + act);
  return ["redesign", lines];
}

/** D-617-lineage-stderr: exact condition-bound `lineage:` stderr lines with identical oracle/effects. */
export function isLineageStderrException(d: LineageStderrDifference): boolean {
  const { python: py, engine: ts, oracle: o, conditions } = d;
  if (conditions.length === 0 || o.stderr !== "" || !sameHead(py, ts, o)) return false;
  if (ts.stdout !== py.stdout || !eq(ts.rows, py.rows) || !ts.stderr.endsWith("\n")) return false;
  const actual = ts.stderr.slice(0, -1).split("\n");
  if (actual.length !== conditions.length) return false;
  const slots = new Set<string>();
  for (let i = 0; i < conditions.length; i++) {
    const [cond, line] = [conditions[i], actual[i]];
    const built = cond === undefined ? null : lineageLineFor(cond);
    if (built === null || line === undefined || slots.has(built[0]) || !built[1].includes(line))
      return false;
    slots.add(built[0]);
  }
  return true;
}

export function isCertifiedBlobsWarningException(d: CertifiedBlobsWarningDifference): boolean {
  const { python: py, engine: ts, oracle: o, cause } = d;
  if (!CERTIFIED_BLOBS_CAUSES.has(cause)) return false;
  if (o.stderr !== "" || !sameHead(py, ts, o) || ts.stdout !== py.stdout || !eq(ts.rows, py.rows))
    return false;
  return ts.stderr === `certified blobs not recorded (${cause}); ${CERTIFIED_BLOBS_REPAIR}\n`;
}
