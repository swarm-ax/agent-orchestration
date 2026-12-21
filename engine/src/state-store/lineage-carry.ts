// Certified-blob carry-over between PRs of one lineage on the v4 state store: the persistence
// half of collapse_certified_blobs in skills/agent-orchestration/scripts/orch_review_lineage.py.
// The caller observes blobs and deps fingerprints from git at the pinned head under review.
import type { SQLOutputValue } from "node:sqlite";

import { record } from "../contracts.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  isFullOid,
  isIncarnationKey,
  storeError,
  type LineageAccess,
  type LineageStart,
  type NoLineageReason,
  type Refusal,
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

const DONORS_SQL = `SELECT c.pr_ref, c.verified_head_sha, l.lineage_id, l.closed_head_sha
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
 * A PR that never closed reuses its own certifications. Another PR's certification carries only
 * into a PR that inherited an allocated incarnation key, only from a donor whose current row has
 * that key, and only if it was verified at the head the donor closed at. Keys are never reused,
 * so a stale start, a reused PR number, or a later push cannot donate.
 */
function admits(row: Record<string, SQLOutputValue>, query: DonorQuery, closed: boolean): boolean {
  const donor = readText(row.pr_ref, "pr_ref");
  const verified = readText(row.verified_head_sha, "verified_head_sha");
  if (!isFullOid(verified)) return false;
  if (donor === query.prRef) return !closed;
  const { start } = query;
  return (
    start.status === "lineage" &&
    start.parent !== undefined &&
    isIncarnationKey(start.lineageId) &&
    row.lineage_id === start.lineageId &&
    row.closed_head_sha === verified
  );
}

function refused(paths: string[], why: Omit<Refusal, "ok">): CollapseCertifiedBlobsResult {
  return { certified: [], uncertified: paths, carried: [], reason: why.reason, detail: why.detail };
}

function readDonors(store: StateReader, query: DonorQuery): CarriedBlob[] {
  const { repo, prRef, paths, observed } = query;
  return store.read((db) => {
    const closed =
      db
        .prepare("SELECT 1 AS hit FROM pr_lineage WHERE repo = ? AND pr_ref = ?")
        .get(repo, prRef) !== undefined;
    const donors = db.prepare(DONORS_SQL);
    const found: CarriedBlob[] = [];
    for (const path of new Set(paths)) {
      const blob = observed.get(path);
      if (blob === undefined || blob === null) continue;
      const row = donors
        .all(repo, path, blob.blobSha, blob.depsFingerprint)
        .find((candidate) => admits(candidate, query, closed));
      if (row !== undefined)
        found.push({
          path,
          donorPrRef: readText(row.pr_ref, "pr_ref"),
          verifiedHeadSha: readText(row.verified_head_sha, "verified_head_sha"),
        });
    }
    return found;
  });
}

/**
 * Splits `paths` into certified and uncertified. A path is certified only when the caller saw
 * a byte-identical blob and deps fingerprint at the pinned head and a committed record from an
 * admissible donor PR matches it exactly; everything else, including degraded access and any
 * store read failure, is uncertified, and nothing is certified partially.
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
