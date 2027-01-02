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

const isObj = (v: unknown): v is JsonRow =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const toBuf = (v: RawBytes): Buffer =>
  typeof v === "string"
    ? Buffer.from(v, "utf8")
    : Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const sameBytes = (a: RawBytes, b: RawBytes): boolean => toBuf(a).equals(toBuf(b));

function sameRawFiles(
  a: Readonly<Record<string, RawBytes>> | undefined,
  b: Readonly<Record<string, RawBytes>> | undefined,
): boolean {
  const [ak, bk] = [Object.keys(a ?? {}).sort(), Object.keys(b ?? {}).sort()];
  if (!eq(ak, bk)) return false;
  return ak.every((k) => sameBytes(a?.[k] ?? "", b?.[k] ?? ""));
}

function exactCertifiedEffects(a: CertifiedEffects, b: CertifiedEffects): boolean {
  return (
    eq(a.writes, b.writes) &&
    sameRawFiles(a.files, b.files) &&
    sameRawFiles(a.rawFiles, b.rawFiles) &&
    (a.forge ?? "") === (b.forge ?? "")
  );
}

function rawMatchesRow(raw: RawBytes, row: JsonRow): boolean {
  const buf = toBuf(raw);
  const text = buf.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(buf)) return false;
  try {
    const parsed: unknown = JSON.parse(text);
    return isObj(parsed) && eq(parsed, row) && JSON.stringify(parsed) === JSON.stringify(row);
  } catch {
    return false;
  }
}

function exactCertifiedRows(
  py: CertifiedSnapshot,
  ts: CertifiedSnapshot,
  o: CertifiedOracleReply,
): boolean {
  if (
    py.rows.length !== ts.rows.length ||
    py.rawRows.length !== py.rows.length ||
    ts.rawRows.length !== ts.rows.length ||
    o.rawRows.length !== py.rows.length
  )
    return false;
  for (let i = 0; i < py.rows.length; i++) {
    const [pr, tr, praw, traw, oraw] = [
      py.rows[i],
      ts.rows[i],
      py.rawRows[i],
      ts.rawRows[i],
      o.rawRows[i],
    ];
    if (
      pr === undefined ||
      tr === undefined ||
      praw === undefined ||
      traw === undefined ||
      oraw === undefined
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

function sameOptionalStream(
  raw: Uint8Array | undefined,
  text: string,
  other: Uint8Array | undefined,
): boolean {
  if (raw === undefined && other === undefined) return true;
  if (raw === undefined || other === undefined) return false;
  return sameBytes(raw, other) && sameBytes(raw, text);
}

function admitsCertification(rows: readonly JsonRow[], cert: CertificationContext): boolean {
  const round = rows[0];
  if (
    rows.length !== 1 ||
    round === undefined ||
    round.event !== "review-round" ||
    typeof round.repo !== "string" ||
    typeof round.ref !== "string"
  )
    return false;
  const options = cert.options ?? DEFAULT_REVIEW_OPTIONS;
  const all = [...(cert.priorRows ?? []), round];
  const indexed = all.map((r, i) => [i, r] as const);
  try {
    const count = numberedRounds(all, { round_counting: options.round_counting }).at(-1) ?? 1;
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
          ...(cert.coverage === undefined ? {} : { coverage: cert.coverage }),
        },
        cert.independence,
      ) === undefined
    );
  } catch {
    return false;
  }
}

export function isCertifiedBlobsWarningException(d: CertifiedBlobsWarningDifference): boolean {
  const { python: py, engine: ts, oracle: o, cause, certification } = d;
  if (!CERTIFIED_BLOBS_CAUSES.has(cause)) return false;
  const wantStderr = `certified blobs not recorded (${cause}); ${CERTIFIED_BLOBS_REPAIR}\n`;
  if (
    o.exit !== 0 ||
    o.stderr !== "" ||
    py.stderr !== "" ||
    ts.stderr !== wantStderr ||
    py.exit !== o.exit ||
    ts.exit !== py.exit ||
    py.stdout !== o.stdout ||
    ts.stdout !== py.stdout ||
    !sameOptionalStream(py.rawStdout, py.stdout, o.rawStdout) ||
    !sameOptionalStream(ts.rawStdout, ts.stdout, o.rawStdout) ||
    !sameOptionalStream(py.rawStderr, py.stderr, o.rawStderr) ||
    !sameOptionalStream(
      ts.rawStderr,
      wantStderr,
      o.rawStderr === undefined ? undefined : toBuf(wantStderr),
    ) ||
    !exactCertifiedEffects(py, o) ||
    !exactCertifiedEffects(ts, o) ||
    !exactCertifiedRows(py, ts, o)
  )
    return false;
  return admitsCertification(ts.rows, certification);
}
