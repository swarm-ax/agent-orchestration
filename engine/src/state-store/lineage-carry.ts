// Certified-blob carry-over between PRs of one lineage on the v4 state store: the persistence
// half of collapse_certified_blobs in skills/agent-orchestration/scripts/orch_review_lineage.py.
// The caller observes blobs and deps fingerprints from git at the pinned head under review.
// A certification is bound to the incarnation it was recorded under: the PR's next closing
// (recordInferredLineage) seals it with that closing's key. Case table: the B3b description.
import { record } from "../contracts.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  isFullOid,
  isIncarnationKey,
  precedes,
  rowOf,
  storeError,
  type LineageAccess,
  type LineageStart,
  type NoLineageReason,
  type Refusal,
  type Row,
} from "./lineage-start.ts";
import { assertNonEmptyText, readText, type StateReader } from "./store.ts";

const FINGERPRINT_RE = pythonRegex("^[0-9a-f]{64}\\Z");
const DRIVE_PREFIX_RE = pythonRegex("^[A-Za-z]:");

/** A blob observed by the caller at the pinned head under review, with its deps fingerprint. */
export type ObservedBlob = {
  readonly path: string;
  readonly blobSha: string;
  readonly depsFingerprint: string;
};

export type CarriedBlob = {
  readonly path: string;
  readonly donorPrRef: string;
  readonly verifiedHeadSha: string;
};

export type CollapseCertifiedBlobsInput = {
  readonly repo: string;
  readonly prRef: string;
  /** resolveLineageStart for this same repo and prRef. */
  readonly start: LineageStart;
  readonly paths: readonly string[];
  readonly observed: readonly ObservedBlob[];
};

export type CollapseCertifiedBlobsResult = {
  readonly certified: string[];
  readonly uncertified: string[];
  readonly carried: CarriedBlob[];
  readonly reason?: NoLineageReason;
  readonly detail?: string;
};

function isSafeRelativePath(path: unknown): path is string {
  if (
    typeof path !== "string" ||
    DRIVE_PREFIX_RE.test(path) ||
    path.includes("\0") ||
    path.includes("\\")
  )
    return false;
  return !path.split("/").some((part) => part === "" || part === "." || part === "..");
}

/** Keeps one complete observation per safe path; a duplicate or malformed one refuses it. */
function observedByPath(observed: readonly ObservedBlob[]): Map<string, ObservedBlob | null> {
  const byPath = new Map<string, ObservedBlob | null>();
  const list: unknown = observed;
  const items: readonly unknown[] = Array.isArray(list) ? list : [];
  for (const item of items) {
    if (!record(item) || !isSafeRelativePath(item.path)) continue;
    const path = item.path;
    const { blobSha, depsFingerprint } = item;
    const blob =
      isFullOid(blobSha) &&
      typeof depsFingerprint === "string" &&
      FINGERPRINT_RE.test(depsFingerprint)
        ? { path, blobSha, depsFingerprint }
        : null;
    byPath.set(path, byPath.has(path) ? null : blob);
  }
  return byPath;
}

const DONORS_SQL = `SELECT c.pr_ref, c.verified_head_sha, l.lineage_id, l.closed_head_sha,
  l.rowid AS seq
  FROM certified_blobs AS c
  LEFT JOIN pr_lineage AS l ON l.repo = c.repo AND l.pr_ref = c.pr_ref
  WHERE c.repo = ? AND c.path = ? AND c.blob_sha = ? AND c.deps_fingerprint = ?
  ORDER BY c.created_at_ms DESC, c.pr_ref ASC`;

type DonorQuery = {
  readonly repo: string;
  readonly prRef: string;
  readonly start: LineageStart;
  readonly paths: readonly string[];
  readonly observed: ReadonlyMap<string, ObservedBlob | null>;
};

/**
 * A PR that never closed reuses its own (unsealed) certifications. Another PR's certification
 * carries only if it was sealed with the head it was verified at plus the key of the closing
 * that followed it, and both equal the donor's current closed head and key, which the recipient
 * inherited (with a parent) from a donor recorded before it. Keys are never reused, so a
 * certification never outlives its incarnation: not past a re-close, a force-push back to an
 * old head, or a reused PR number.
 */
function admits(row: Row, query: DonorQuery, own: Row | undefined): boolean {
  const donor = readText(row.pr_ref, "pr_ref");
  const verified = readText(row.verified_head_sha, "verified_head_sha");
  if (donor === query.prRef) return own === undefined && isFullOid(verified);
  const { start } = query;
  const closed = row.closed_head_sha;
  return (
    start.status === "lineage" &&
    start.parent !== undefined &&
    isIncarnationKey(start.lineageId) &&
    row.lineage_id === start.lineageId &&
    isFullOid(closed) &&
    verified === closed + start.lineageId &&
    precedes(row.seq, own)
  );
}

function refused(paths: string[], why: Omit<Refusal, "ok">): CollapseCertifiedBlobsResult {
  return { certified: [], uncertified: paths, carried: [], reason: why.reason, detail: why.detail };
}

function readDonors(store: StateReader, query: DonorQuery): CarriedBlob[] {
  const { repo, prRef, paths, observed } = query;
  return store.read((db) => {
    const own = rowOf(db, repo, prRef);
    const donors = db.prepare(DONORS_SQL);
    const found: CarriedBlob[] = [];
    for (const path of new Set(paths)) {
      const blob = observed.get(path);
      if (blob === undefined || blob === null) continue;
      const row = donors
        .all(repo, path, blob.blobSha, blob.depsFingerprint)
        .find((candidate) => admits(candidate, query, own));
      if (row === undefined) continue;
      const donorPrRef = readText(row.pr_ref, "pr_ref");
      const at = donorPrRef === prRef ? row.verified_head_sha : row.closed_head_sha;
      found.push({ path, donorPrRef, verifiedHeadSha: readText(at, "verified_head_sha") });
    }
    return found;
  });
}

/**
 * Splits `paths` into certified and uncertified. A path is certified only when the caller saw
 * a byte-identical blob and deps fingerprint at the pinned head and a committed record from an
 * admissible donor PR matches it exactly; everything else, including degraded access, a
 * certification recorded after its PR's latest closing, and any store read failure, is
 * uncertified, and nothing is certified partially.
 */
export function collapseCertifiedBlobs(
  access: LineageAccess,
  input: CollapseCertifiedBlobsInput,
): CollapseCertifiedBlobsResult {
  const list: unknown = input.paths;
  if (!Array.isArray(list)) return { certified: [], uncertified: [], carried: [] };
  const paths = [...input.paths];
  const { start } = input;
  if (!access.ok) return refused(paths, access);
  if (start.status === "no-lineage") return refused(paths, start);
  const repo = assertNonEmptyText(input.repo, "repo");
  const prRef = assertNonEmptyText(input.prRef, "prRef");
  const observed = observedByPath(input.observed);
  let carried: CarriedBlob[];
  try {
    carried = readDonors(access.store, { repo, prRef, start, paths, observed });
  } catch (error) {
    return refused(paths, storeError(error));
  }
  const certifiedPaths = new Set(carried.map((blob) => blob.path));
  const certified: string[] = [];
  const uncertified: string[] = [];
  for (const path of paths) (certifiedPaths.has(path) ? certified : uncertified).push(path);
  return { certified, uncertified, carried };
}
