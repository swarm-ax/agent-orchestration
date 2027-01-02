import { isDeepStrictEqual as eq, types } from "node:util";

import { uncertified } from "../../src/commands/review/lineage-round.ts";
import {
  numberedRounds,
  reviewOutcome,
  type ReviewOptions,
} from "../../src/commands/review/outcome.ts";
import { REVIEW_BLOCKING_CLASSES } from "../../src/commands/review/report.ts";
import { sameRun, type Independence } from "../../src/commands/review/resolutions.ts";

export const CERTIFIED_BLOBS_WARNING_ID = "D-certified-blobs-warning";

type RawBytes = string | Uint8Array;
type JsonRow = Readonly<Record<string, unknown>>;
type CertifiedEffects = {
  readonly writes: readonly string[];
  readonly files?: Readonly<Record<string, string>>;
  readonly forge?: string;
  readonly rawStdout?: Uint8Array;
  readonly rawStderr?: Uint8Array;
  readonly rawFiles?: Readonly<Record<string, RawBytes>>;
};
type CertifiedOracleReply = CertifiedEffects & {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly rawRows: readonly RawBytes[];
};
type CertifiedSnapshot = CertifiedOracleReply & { readonly rows: readonly JsonRow[] };
type CertificationContext = {
  readonly replayed: boolean;
  readonly priorRows?: readonly JsonRow[];
  readonly options?: ReviewOptions;
  readonly independence?: Independence;
};
export type CertifiedBlobsWarningDifference = {
  readonly python: CertifiedSnapshot;
  readonly engine: CertifiedSnapshot;
  readonly oracle: CertifiedOracleReply;
  readonly cause: string;
  readonly certification: CertificationContext;
};

const CERTIFIED_BLOBS_REPAIR =
  "the round stands and its blobs stay uncertified; check or rebuild the state store, and a later clean round certifies them";
const CERTIFIED_BLOBS_CAUSES = new Set(
  "the git range failed|the round's reviews could not be read|the state store cannot be opened|the state store write failed|the state store has a newer or unknown schema|the state store is locked|the state store predates the lineage tables|the state store failed|the clock failed|a changed path is not UTF-8|lineage is off".split(
    "|",
  ),
);
const DEFAULT_REVIEW_OPTIONS: ReviewOptions = {
  max_rounds: 3,
  stop_on_regression: true,
  after_cap_blocking: [],
};
const ORACLE_REQ = ["exit", "stdout", "stderr", "writes", "rawRows"];
const SNAP_REQ = [...ORACLE_REQ, "rows"];
const SIDE_OPT = ["files", "forge", "rawStdout", "rawStderr", "rawFiles"];
const BLOCKING_CLASSES = new Set<string>(REVIEW_BLOCKING_CLASSES);
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true });

export function isPlainObj(v: unknown): v is JsonRow {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export const isWellFormed = (v: unknown): v is string => typeof v === "string" && v.isWellFormed();

export function isDenseArray<T>(v: unknown, itemOk: (x: unknown) => x is T): v is readonly T[] {
  if (!Array.isArray(v)) return false;
  for (let i = 0; i < v.length; i++) if (!Object.hasOwn(v, i) || !itemOk(v[i])) return false;
  return true;
}

export const isStringArray = (v: unknown): v is readonly string[] => isDenseArray(v, isWellFormed);

const isBytes = (v: unknown): v is Uint8Array => types.isUint8Array(v);
const isRawBytes = (v: unknown): v is RawBytes => isWellFormed(v) || isBytes(v);
const isBlockingClass = (v: unknown): v is string => isWellFormed(v) && BLOCKING_CLASSES.has(v);

function onlyKeys(o: JsonRow, req: readonly string[], opt: readonly string[]): boolean {
  if (Object.getOwnPropertySymbols(o).length > 0) return false;
  for (const k of req) if (!Object.hasOwn(o, k)) return false;
  for (const k of Object.keys(o)) if (!req.includes(k) && !opt.includes(k)) return false;
  return true;
}

function validMap(v: unknown, valOk: (x: unknown) => boolean): boolean {
  if (!isPlainObj(v) || Object.getOwnPropertySymbols(v).length > 0) return false;
  for (const k of Object.keys(v)) if (!isWellFormed(k) || !valOk(v[k])) return false;
  return true;
}

const validSideOpt = (v: JsonRow): boolean =>
  (v.files === undefined || validMap(v.files, isWellFormed)) &&
  (v.rawFiles === undefined || validMap(v.rawFiles, isRawBytes)) &&
  (v.forge === undefined || isWellFormed(v.forge)) &&
  (v.rawStdout === undefined || isBytes(v.rawStdout)) &&
  (v.rawStderr === undefined || isBytes(v.rawStderr));

function validSide(v: unknown, withRows: boolean): boolean {
  if (!isPlainObj(v) || !onlyKeys(v, withRows ? SNAP_REQ : ORACLE_REQ, SIDE_OPT)) return false;
  return (
    typeof v.exit === "number" &&
    Number.isInteger(v.exit) &&
    isWellFormed(v.stdout) &&
    isWellFormed(v.stderr) &&
    isStringArray(v.writes) &&
    isDenseArray(v.rawRows, isRawBytes) &&
    (!withRows || isDenseArray(v.rows, isPlainObj)) &&
    validSideOpt(v)
  );
}

function validReviewOptions(v: unknown): v is ReviewOptions {
  const req = ["max_rounds", "stop_on_regression", "after_cap_blocking"];
  const opt = ["block_followups_before_cap", "round_counting", "block_other_in_delta"];
  if (!isPlainObj(v) || !onlyKeys(v, req, opt)) return false;
  return (
    typeof v.max_rounds === "number" &&
    Number.isInteger(v.max_rounds) &&
    v.max_rounds >= 1 &&
    v.max_rounds <= 2 ** 31 - 1 &&
    typeof v.stop_on_regression === "boolean" &&
    isDenseArray(v.after_cap_blocking, isBlockingClass) &&
    new Set(v.after_cap_blocking).size === v.after_cap_blocking.length &&
    (v.block_followups_before_cap === undefined ||
      typeof v.block_followups_before_cap === "boolean") &&
    (v.round_counting === undefined ||
      v.round_counting === "patch" ||
      v.round_counting === "review") &&
    (v.block_other_in_delta === undefined || typeof v.block_other_in_delta === "boolean")
  );
}

function validIndependence(v: unknown): v is Independence | undefined {
  if (v === undefined) return true;
  if (
    !isPlainObj(v) ||
    !onlyKeys(v, ["authors", "verifies"], []) ||
    !types.isSet(v.authors) ||
    typeof v.verifies !== "function"
  )
    return false;
  for (const author of v.authors) if (!isWellFormed(author)) return false;
  return true;
}

function validCert(v: unknown): v is CertificationContext {
  if (
    !isPlainObj(v) ||
    !onlyKeys(v, ["replayed"], ["priorRows", "options", "independence"]) ||
    typeof v.replayed !== "boolean"
  )
    return false;
  if (v.priorRows !== undefined && !isDenseArray(v.priorRows, isPlainObj)) return false;
  if (v.options !== undefined && !validReviewOptions(v.options)) return false;
  return validIndependence(v.independence);
}

function validCertifiedDiff(d: unknown): d is CertifiedBlobsWarningDifference {
  return (
    isPlainObj(d) &&
    onlyKeys(d, ["python", "engine", "oracle", "cause", "certification"], []) &&
    isWellFormed(d.cause) &&
    CERTIFIED_BLOBS_CAUSES.has(d.cause) &&
    validSide(d.python, true) &&
    validSide(d.engine, true) &&
    validSide(d.oracle, false) &&
    validCert(d.certification)
  );
}

const toBuf = (v: RawBytes): Buffer =>
  typeof v === "string"
    ? Buffer.from(v, "utf8")
    : Buffer.from(v.buffer, v.byteOffset, v.byteLength);

const sameBytes = (a: RawBytes, b: RawBytes): boolean =>
  typeof a === "string" && typeof b === "string" ? a === b : toBuf(a).equals(toBuf(b));

function sameOptFileMap(
  a: JsonRow,
  b: JsonRow,
  key: "files" | "rawFiles",
  rawValues: boolean,
): boolean {
  const [ha, hb] = [Object.hasOwn(a, key), Object.hasOwn(b, key)];
  if (ha !== hb) return false;
  if (!ha) return true;
  const [av, bv] = [a[key], b[key]];
  if (av === undefined && bv === undefined) return true;
  if (!isPlainObj(av) || !isPlainObj(bv)) return false;
  if (Object.getOwnPropertySymbols(av).length > 0 || Object.getOwnPropertySymbols(bv).length > 0)
    return false;
  const [ak, bk] = [Object.keys(av).sort(), Object.keys(bv).sort()];
  if (!eq(ak, bk)) return false;
  for (const k of ak) {
    if (!Object.hasOwn(av, k) || !Object.hasOwn(bv, k)) return false;
    const [x, y] = [av[k], bv[k]];
    if (rawValues) {
      if (!isRawBytes(x) || !isRawBytes(y) || !sameBytes(x, y)) return false;
    } else if (!isWellFormed(x) || x !== y) {
      return false;
    }
  }
  return true;
}

export const sameOptFiles = (a: JsonRow, b: JsonRow): boolean =>
  sameOptFileMap(a, b, "files", false);

export function sameOptForge(a: JsonRow, b: JsonRow): boolean {
  const [ha, hb] = [Object.hasOwn(a, "forge"), Object.hasOwn(b, "forge")];
  if (ha !== hb) return false;
  if (!ha) return true;
  const [av, bv] = [a.forge, b.forge];
  if (av === undefined && bv === undefined) return true;
  return isWellFormed(av) && av === bv;
}

const exactCertifiedEffects = (a: JsonRow, b: JsonRow): boolean =>
  eq(a.writes, b.writes) &&
  sameOptFiles(a, b) &&
  sameOptFileMap(a, b, "rawFiles", true) &&
  sameOptForge(a, b);

function rawMatchesRow(raw: RawBytes, row: JsonRow): boolean {
  try {
    const text = typeof raw === "string" ? raw : UTF8_STRICT.decode(raw);
    const parsed: unknown = JSON.parse(text);
    return isPlainObj(parsed) && eq(parsed, row) && JSON.stringify(parsed) === JSON.stringify(row);
  } catch {
    return false;
  }
}

function exactCertifiedRows(
  py: CertifiedSnapshot,
  ts: CertifiedSnapshot,
  o: CertifiedOracleReply,
): boolean {
  const len = py.rows.length;
  if (
    ts.rows.length !== len ||
    py.rawRows.length !== len ||
    ts.rawRows.length !== len ||
    o.rawRows.length !== len
  )
    return false;
  for (let i = 0; i < len; i++) {
    const [pr, tr, praw, traw, oraw] = [
      py.rows[i],
      ts.rows[i],
      py.rawRows[i],
      ts.rawRows[i],
      o.rawRows[i],
    ];
    if (!pr || !tr || praw === undefined || traw === undefined || oraw === undefined) return false;
    if (
      !sameBytes(praw, traw) ||
      !sameBytes(praw, oraw) ||
      !rawMatchesRow(praw, pr) ||
      !rawMatchesRow(traw, tr)
    )
      return false;
  }
  return true;
}

function sameOptStream(
  a: JsonRow,
  b: JsonRow,
  key: "rawStdout" | "rawStderr",
  aText: string,
  bText: string,
): boolean {
  const [ha, hb] = [Object.hasOwn(a, key), Object.hasOwn(b, key)];
  if (ha !== hb) return false;
  if (!ha) return true;
  const [av, bv] = [a[key], b[key]];
  if (av === undefined && bv === undefined) return true;
  return isBytes(av) && isBytes(bv) && sameBytes(av, aText) && sameBytes(bv, bText);
}

function admitsCertification(rows: readonly JsonRow[], cert: CertificationContext): boolean {
  if (cert.replayed) return false;
  const round = rows[0];
  if (
    rows.length !== 1 ||
    round === undefined ||
    round.event !== "review-round" ||
    !isWellFormed(round.repo) ||
    !isWellFormed(round.ref)
  )
    return false;
  const prior = cert.priorRows ?? [];
  for (const prev of prior) if (sameRun(prev.run_id, round.run_id)) return false;
  const options = cert.options ?? DEFAULT_REVIEW_OPTIONS;
  const all = [...prior, round];
  const indexed = all.map((r, i) => [i, r] as const);
  try {
    const count = numberedRounds(all, { round_counting: options.round_counting }).at(-1);
    if (typeof count !== "number") return false;
    const outcome = reviewOutcome(round, count, options);
    return (
      uncertified(
        {
          repo: round.repo,
          prRef: round.ref,
          row: round,
          outcome,
          replayed: false,
          rows: indexed,
          options,
        },
        cert.independence,
      ) === undefined
    );
  } catch {
    return false;
  }
}

function checkCertifiedBlobsWarning(d: CertifiedBlobsWarningDifference): boolean {
  if (!validCertifiedDiff(d)) return false;
  const { python: py, engine: ts, oracle: o, cause, certification } = d;
  const wantStderr = `certified blobs not recorded (${cause}); ${CERTIFIED_BLOBS_REPAIR}\n`;
  if (
    o.exit !== 0 ||
    o.stderr !== "" ||
    py.stderr !== "" ||
    ts.stderr !== wantStderr ||
    py.exit !== 0 ||
    ts.exit !== 0 ||
    py.stdout !== o.stdout ||
    ts.stdout !== o.stdout ||
    !sameOptStream(py, o, "rawStdout", py.stdout, o.stdout) ||
    !sameOptStream(ts, o, "rawStdout", ts.stdout, o.stdout) ||
    !sameOptStream(py, o, "rawStderr", py.stderr, o.stderr) ||
    !sameOptStream(ts, o, "rawStderr", wantStderr, o.stderr) ||
    !exactCertifiedEffects(py, o) ||
    !exactCertifiedEffects(ts, o) ||
    !exactCertifiedRows(py, ts, o)
  )
    return false;
  return admitsCertification(ts.rows, certification);
}

export function isCertifiedBlobsWarningException(d: CertifiedBlobsWarningDifference): boolean {
  try {
    return checkCertifiedBlobsWarning(d);
  } catch {
    return false;
  }
}
