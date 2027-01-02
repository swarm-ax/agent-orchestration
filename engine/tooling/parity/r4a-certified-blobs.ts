import { isDeepStrictEqual as eq } from "node:util";

import type { CoverageOptions } from "../../src/commands/review/coverage.ts";
import { uncertified } from "../../src/commands/review/lineage-round.ts";
import {
  numberedRounds,
  reviewOutcome,
  type ReviewOptions,
} from "../../src/commands/review/outcome.ts";
import type { Independence } from "../../src/commands/review/resolutions.ts";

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
  readonly coverage?: CoverageOptions;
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

export function isPlainObj(v: unknown): v is JsonRow {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export const isArray = (v: unknown): v is readonly unknown[] => Array.isArray(v);

export const isStringArray = (v: unknown): v is readonly string[] =>
  isArray(v) && v.every((item) => typeof item === "string");

const isRawBytes = (v: unknown): v is RawBytes => typeof v === "string" || v instanceof Uint8Array;
const toBuf = (v: RawBytes): Buffer =>
  typeof v === "string"
    ? Buffer.from(v, "utf8")
    : Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const sameBytes = (a: RawBytes, b: RawBytes): boolean => toBuf(a).equals(toBuf(b));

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
  const [ak, bk] = [Object.keys(av).sort(), Object.keys(bv).sort()];
  if (!eq(ak, bk)) return false;
  for (const k of ak) {
    if (!Object.hasOwn(av, k) || !Object.hasOwn(bv, k)) return false;
    const [x, y] = [av[k], bv[k]];
    if (rawValues) {
      if (!isRawBytes(x) || !isRawBytes(y) || !sameBytes(x, y)) return false;
    } else if (typeof x !== "string" || x !== y) {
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
  return typeof av === "string" && av === bv;
}

function exactCertifiedEffects(a: JsonRow, b: JsonRow): boolean {
  return (
    isStringArray(a.writes) &&
    isStringArray(b.writes) &&
    eq(a.writes, b.writes) &&
    sameOptFiles(a, b) &&
    sameOptFileMap(a, b, "rawFiles", true) &&
    sameOptForge(a, b)
  );
}

function rawMatchesRow(raw: RawBytes, row: JsonRow): boolean {
  const buf = toBuf(raw);
  const text = buf.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(buf)) return false;
  try {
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
  const pyRows: unknown = py.rows;
  const tsRows: unknown = ts.rows;
  const pyRaw: unknown = py.rawRows;
  const tsRaw: unknown = ts.rawRows;
  const oRaw: unknown = o.rawRows;
  if (
    !isArray(pyRows) ||
    !isArray(tsRows) ||
    !isArray(pyRaw) ||
    !isArray(tsRaw) ||
    !isArray(oRaw) ||
    pyRows.length !== tsRows.length ||
    pyRaw.length !== pyRows.length ||
    tsRaw.length !== tsRows.length ||
    oRaw.length !== pyRows.length
  )
    return false;
  for (let i = 0; i < pyRows.length; i++) {
    const [pr, tr, praw, traw, oraw] = [pyRows[i], tsRows[i], pyRaw[i], tsRaw[i], oRaw[i]];
    if (
      !isPlainObj(pr) ||
      !isPlainObj(tr) ||
      !isRawBytes(praw) ||
      !isRawBytes(traw) ||
      !isRawBytes(oraw)
    )
      return false;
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
  return (
    av instanceof Uint8Array &&
    bv instanceof Uint8Array &&
    sameBytes(av, aText) &&
    sameBytes(bv, bText)
  );
}

function validOptionalObj(obj: JsonRow, key: string): boolean {
  if (!Object.hasOwn(obj, key) || obj[key] === undefined) return true;
  return isPlainObj(obj[key]);
}

function validIndependence(v: unknown): v is Independence | undefined {
  if (v === undefined) return true;
  return isPlainObj(v) && v.authors instanceof Set && typeof v.verifies === "function";
}

function admitsCertification(rows: readonly JsonRow[], cert: unknown): boolean {
  if (!isPlainObj(cert) || typeof cert.replayed !== "boolean") return false;
  if (!validOptionalObj(cert, "options") || !validOptionalObj(cert, "coverage")) return false;
  if (Object.hasOwn(cert, "priorRows") && cert.priorRows !== undefined) {
    if (!isArray(cert.priorRows) || !cert.priorRows.every(isPlainObj)) return false;
  }
  if (!validIndependence(cert.independence)) return false;
  const round = rows[0];
  if (
    rows.length !== 1 ||
    !isPlainObj(round) ||
    round.event !== "review-round" ||
    typeof round.repo !== "string" ||
    typeof round.ref !== "string"
  )
    return false;
  const options =
    cert.options === undefined ? DEFAULT_REVIEW_OPTIONS : (cert.options as ReviewOptions);
  const prior = cert.priorRows === undefined ? [] : (cert.priorRows as readonly JsonRow[]);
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
          replayed: cert.replayed,
          rows: indexed,
          options,
          ...(cert.coverage === undefined ? {} : { coverage: cert.coverage as CoverageOptions }),
        },
        cert.independence,
      ) === undefined
    );
  } catch {
    return false;
  }
}

function exactCertifiedStreams(
  py: CertifiedSnapshot,
  ts: CertifiedSnapshot,
  o: CertifiedOracleReply,
  wantStderr: string,
): boolean {
  return (
    typeof o.stdout === "string" &&
    typeof o.stderr === "string" &&
    o.exit === 0 &&
    o.stderr === "" &&
    py.stderr === "" &&
    ts.stderr === wantStderr &&
    py.exit === o.exit &&
    ts.exit === py.exit &&
    py.stdout === o.stdout &&
    ts.stdout === py.stdout &&
    sameOptStream(py, o, "rawStdout", py.stdout, o.stdout) &&
    sameOptStream(ts, o, "rawStdout", ts.stdout, o.stdout) &&
    sameOptStream(py, o, "rawStderr", py.stderr, o.stderr) &&
    sameOptStream(ts, o, "rawStderr", wantStderr, o.stderr)
  );
}

export function isCertifiedBlobsWarningException(d: CertifiedBlobsWarningDifference): boolean {
  if (!isPlainObj(d)) return false;
  const { python: py, engine: ts, oracle: o, cause, certification } = d;
  if (!isPlainObj(py) || !isPlainObj(ts) || !isPlainObj(o)) return false;
  if (typeof cause !== "string" || !CERTIFIED_BLOBS_CAUSES.has(cause)) return false;
  const wantStderr = `certified blobs not recorded (${cause}); ${CERTIFIED_BLOBS_REPAIR}\n`;
  if (
    !exactCertifiedStreams(py, ts, o, wantStderr) ||
    !exactCertifiedEffects(py, o) ||
    !exactCertifiedEffects(ts, o) ||
    !exactCertifiedRows(py, ts, o)
  )
    return false;
  return admitsCertification(ts.rows, certification);
}
