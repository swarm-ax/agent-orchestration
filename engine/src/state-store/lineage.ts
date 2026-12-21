import type { SQLOutputValue } from "node:sqlite";

import {
  assertNonEmptyText,
  assertNonNegativeInt,
  assertPositiveInt,
  readCount,
  readText,
  type StateReader,
  type StateStore,
} from "./store.ts";

const MATCH_JACCARD = 0.6;
const ISSUE_JACCARD = 0.4;
const SIMPLIFY_RATIO = 0.65;
const MONOLITH_LOC = 600;
const MONOLITH_RATIO = 0.5;
const MIN_BLOCKED_DEPTH = 2;
const DEFAULT_LIMIT = 200;

export type PrLineageEntry = {
  readonly repo: string;
  readonly prRef: string;
  readonly lineageId: string;
  readonly depth: number;
  readonly epoch: number;
  readonly closedHeadSha: string;
  readonly prodFiles: readonly string[];
  readonly prodLoc: number;
  readonly linkedIssues: readonly string[];
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
};

export type RecordPrLineageInput = Omit<PrLineageEntry, "createdAtMs" | "updatedAtMs" | "epoch"> & {
  readonly epoch?: number;
  readonly nowMs: number;
};

export type InferLineageInput = {
  readonly repo: string;
  readonly prRef: string;
  readonly prodFiles: readonly string[];
  readonly prodLoc: number;
  readonly linkedIssues: readonly string[];
  readonly sinceMs?: number;
  readonly limit?: number;
};

export type LineageInference = {
  readonly lineageId: string;
  readonly depth: number;
  readonly epoch: number;
  readonly parent?: PrLineageEntry;
  readonly similarity: number;
  readonly sharedIssues: readonly string[];
  readonly resetBySimplification: boolean;
};

export type LineageGuardInput = {
  readonly depth: number;
  readonly prodLoc: number;
  readonly parentProdLoc?: number;
};

export type LineageGuardResult =
  | { readonly allow: true }
  | {
      readonly allow: false;
      readonly reason: "lineage-split-required";
      readonly depth: number;
      readonly prodLoc: number;
      readonly parentProdLoc: number;
    };

export type CertifiedBlob = {
  readonly repo: string;
  readonly prRef: string;
  readonly path: string;
  readonly blobSha: string;
  readonly depsFingerprint: string;
  readonly verifiedHeadSha: string;
  readonly createdAtMs: number;
};

export type FindCertifiedBlobInput = Omit<CertifiedBlob, "verifiedHeadSha" | "createdAtMs">;

function normalizeStringSet(values: readonly string[]): Set<string> {
  const result = new Set<string>();
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) result.add(value);
  }
  return result;
}

function normalizeStringList(values: readonly string[], name: string): string[] {
  const input: unknown = values;
  if (!Array.isArray(input)) throw new TypeError(`${name} must be an array of strings`);
  const seen = new Set<string>();
  const sorted: string[] = [];
  for (const value of values) {
    assertNonEmptyText(value, `${name}[]`);
    if (!seen.has(value)) {
      seen.add(value);
      sorted.push(value);
    }
  }
  sorted.sort();
  return sorted;
}

function parseStringArrayJson(raw: unknown, name: string): string[] {
  const text = readText(raw, name);
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new TypeError(`${name} must be a JSON array`);
  return parsed.map((item) => readText(item, `${name}[]`));
}

function toPrLineageEntry(row: Record<string, SQLOutputValue>): PrLineageEntry {
  return {
    repo: readText(row.repo, "repo"),
    prRef: readText(row.pr_ref, "pr_ref"),
    lineageId: readText(row.lineage_id, "lineage_id"),
    depth: readCount(row.depth, "depth"),
    epoch: readCount(row.epoch, "epoch"),
    closedHeadSha: readText(row.closed_head_sha, "closed_head_sha"),
    prodFiles: parseStringArrayJson(row.prod_files_json, "prod_files_json"),
    prodLoc: readCount(row.prod_loc, "prod_loc"),
    linkedIssues: parseStringArrayJson(row.linked_issues_json, "linked_issues_json"),
    createdAtMs: readCount(row.created_at_ms, "created_at_ms"),
    updatedAtMs: readCount(row.updated_at_ms, "updated_at_ms"),
  };
}

function toCertifiedBlob(row: Record<string, SQLOutputValue>): CertifiedBlob {
  return {
    repo: readText(row.repo, "repo"),
    prRef: readText(row.pr_ref, "pr_ref"),
    path: readText(row.path, "path"),
    blobSha: readText(row.blob_sha, "blob_sha"),
    depsFingerprint: readText(row.deps_fingerprint, "deps_fingerprint"),
    verifiedHeadSha: readText(row.verified_head_sha, "verified_head_sha"),
    createdAtMs: readCount(row.created_at_ms, "created_at_ms"),
  };
}

export function jaccardSimilarity(left: readonly string[], right: readonly string[]): number {
  const leftSet = normalizeStringSet(left);
  const rightSet = normalizeStringSet(right);
  if (leftSet.size === 0 && rightSet.size === 0) return 0;
  let intersection = 0;
  for (const item of leftSet) {
    if (rightSet.has(item)) intersection += 1;
  }
  const union = leftSet.size + rightSet.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function recordPrLineage(store: StateStore, input: RecordPrLineageInput): PrLineageEntry {
  const repo = assertNonEmptyText(input.repo, "repo");
  const prRef = assertNonEmptyText(input.prRef, "prRef");
  const lineageId = assertNonEmptyText(input.lineageId, "lineageId");
  const depth = assertNonNegativeInt(input.depth, "depth");
  const closedHeadSha = assertNonEmptyText(input.closedHeadSha, "closedHeadSha");
  const prodFiles = normalizeStringList(input.prodFiles, "prodFiles");
  const prodLoc = assertNonNegativeInt(input.prodLoc, "prodLoc");
  const linkedIssues = normalizeStringList(input.linkedIssues, "linkedIssues");
  const nowMs = assertNonNegativeInt(input.nowMs, "nowMs");
  const requestedEpoch =
    input.epoch === undefined ? undefined : assertNonNegativeInt(input.epoch, "epoch");

  return store.tx((db) => {
    const existing = db
      .prepare(
        "SELECT lineage_id, depth, epoch, prod_loc FROM pr_lineage WHERE repo = ? AND pr_ref = ?",
      )
      .get(repo, prRef);
    const maxRow = db
      .prepare("SELECT MAX(epoch) AS max_epoch FROM pr_lineage WHERE repo = ? AND lineage_id = ?")
      .get(repo, lineageId);
    const hasLineage = maxRow?.max_epoch !== null && maxRow?.max_epoch !== undefined;
    const maxEpoch = hasLineage ? readCount(maxRow.max_epoch, "max_epoch") : 0;
    let epoch = requestedEpoch ?? 0;
    if (existing !== undefined && readText(existing.lineage_id, "lineage_id") === lineageId) {
      const prevDepth = readCount(existing.depth, "depth");
      const prevEpoch = readCount(existing.epoch, "epoch");
      const prevLoc = readCount(existing.prod_loc, "prod_loc");
      epoch =
        prevDepth === 0 && depth === 0 && prevLoc === prodLoc
          ? prevEpoch
          : prevDepth > 0 && depth === 0
            ? Math.max(maxEpoch + 1, epoch)
            : Math.max(prevEpoch, epoch);
    } else if (hasLineage && requestedEpoch === undefined) {
      epoch = depth === 0 ? maxEpoch + 1 : maxEpoch;
    }

    db.prepare(`INSERT INTO pr_lineage(
        repo, pr_ref, lineage_id, depth, epoch, closed_head_sha, prod_files_json,
        prod_loc, linked_issues_json, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(repo, pr_ref) DO UPDATE SET
        lineage_id=excluded.lineage_id, depth=excluded.depth, epoch=excluded.epoch,
        closed_head_sha=excluded.closed_head_sha, prod_files_json=excluded.prod_files_json,
        prod_loc=excluded.prod_loc, linked_issues_json=excluded.linked_issues_json,
        updated_at_ms=MAX(pr_lineage.updated_at_ms, excluded.updated_at_ms)`).run(
      repo,
      prRef,
      lineageId,
      depth,
      epoch,
      closedHeadSha,
      JSON.stringify(prodFiles),
      prodLoc,
      JSON.stringify(linkedIssues),
      nowMs,
      nowMs,
    );
    const row = db
      .prepare("SELECT * FROM pr_lineage WHERE repo = ? AND pr_ref = ?")
      .get(repo, prRef);
    if (row === undefined) throw new Error("Failed to read recorded PR lineage");
    return toPrLineageEntry(row);
  });
}

export function listRecentPrLineage(
  store: StateReader,
  repo: string,
  sinceMs: number,
  limit?: number,
  excludePrRef?: string,
): PrLineageEntry[] {
  assertNonEmptyText(repo, "repo");
  assertNonNegativeInt(sinceMs, "sinceMs");
  if (limit !== undefined) assertPositiveInt(limit, "limit");
  if (excludePrRef !== undefined) assertNonEmptyText(excludePrRef, "excludePrRef");
  const args: (string | number)[] = [repo, sinceMs];
  let sql = "SELECT * FROM pr_lineage WHERE repo = ? AND updated_at_ms >= ?";
  if (excludePrRef !== undefined) {
    sql += " AND pr_ref <> ?";
    args.push(excludePrRef);
  }
  sql += " ORDER BY updated_at_ms DESC, depth DESC, pr_ref ASC";
  if (limit !== undefined) {
    sql += " LIMIT ?";
    args.push(limit);
  }
  return store.read((db) =>
    db
      .prepare(sql)
      .all(...args)
      .map(toPrLineageEntry),
  );
}

function findSharedIssues(left: readonly string[], right: readonly string[]): string[] {
  const rightSet = normalizeStringSet(right);
  const shared: string[] = [];
  for (const issue of normalizeStringSet(left)) {
    if (rightSet.has(issue)) shared.push(issue);
  }
  shared.sort();
  return shared;
}

function selectEpochParent(
  candidates: readonly PrLineageEntry[],
  matches: readonly { readonly entry: PrLineageEntry }[],
  winningId: string,
  fallback: PrLineageEntry,
): { readonly parent: PrLineageEntry; readonly epoch: number } {
  const epochEntries = candidates.filter((e) => e.lineageId === winningId);
  const epoch = epochEntries.reduce((max, e) => Math.max(max, e.epoch), 0);
  const current = epochEntries.filter((e) => e.epoch === epoch);
  const epochFallback =
    current.filter((e) => e.depth === 0).sort((a, b) => a.createdAtMs - b.createdAtMs)[0] ??
    current[0] ??
    fallback;
  const epochMatches = matches.filter(
    ({ entry }) => entry.lineageId === winningId && entry.epoch === epoch,
  );
  let parent = epochMatches[0]?.entry ?? epochFallback;
  for (const { entry } of epochMatches) {
    if (
      entry.depth > parent.depth ||
      (entry.depth === parent.depth && entry.prodLoc > parent.prodLoc)
    )
      parent = entry;
  }
  return { parent, epoch };
}

export function inferLineage(store: StateReader, input: InferLineageInput): LineageInference {
  const repo = assertNonEmptyText(input.repo, "repo");
  const prRef = assertNonEmptyText(input.prRef, "prRef");
  const prodFiles = normalizeStringList(input.prodFiles, "prodFiles");
  const prodLoc = assertNonNegativeInt(input.prodLoc, "prodLoc");
  const linkedIssues = normalizeStringList(input.linkedIssues, "linkedIssues");
  const sinceMs = assertNonNegativeInt(input.sinceMs ?? 0, "sinceMs");
  const limit = assertPositiveInt(input.limit ?? DEFAULT_LIMIT, "limit");
  const candidates = listRecentPrLineage(store, repo, sinceMs, limit, prRef);
  type Match = {
    readonly entry: PrLineageEntry;
    readonly similarity: number;
    readonly sharedIssues: readonly string[];
  };
  const matches: Match[] = [];
  let best: Match | undefined;
  for (const entry of candidates) {
    const similarity = jaccardSimilarity(prodFiles, entry.prodFiles);
    const sharedIssues = findSharedIssues(linkedIssues, entry.linkedIssues);
    if (similarity >= MATCH_JACCARD || (sharedIssues.length > 0 && similarity >= ISSUE_JACCARD)) {
      const match: Match = { entry, similarity, sharedIssues };
      matches.push(match);
      if (best === undefined || similarity > best.similarity) best = match;
    }
  }
  if (best === undefined) {
    return {
      lineageId: `${repo}#${prRef}`,
      depth: 0,
      epoch: 0,
      similarity: 0,
      sharedIssues: [],
      resetBySimplification: false,
    };
  }
  const winningId = best.entry.lineageId;
  const { parent, epoch } = selectEpochParent(candidates, matches, winningId, best.entry);
  const resetBySimplification = prodLoc <= SIMPLIFY_RATIO * parent.prodLoc;
  return {
    lineageId: winningId,
    depth: resetBySimplification ? 0 : parent.depth + 1,
    epoch: resetBySimplification ? epoch + 1 : epoch,
    parent,
    similarity: best.similarity,
    sharedIssues: best.sharedIssues,
    resetBySimplification,
  };
}

export function evaluateLineageGuard(input: LineageGuardInput): LineageGuardResult {
  const depth = assertNonNegativeInt(input.depth, "depth");
  const prodLoc = assertNonNegativeInt(input.prodLoc, "prodLoc");
  if (input.parentProdLoc === undefined) return { allow: true };
  const parentProdLoc = assertNonNegativeInt(input.parentProdLoc, "parentProdLoc");
  return depth >= MIN_BLOCKED_DEPTH &&
    prodLoc > MONOLITH_LOC &&
    prodLoc > MONOLITH_RATIO * parentProdLoc
    ? { allow: false, reason: "lineage-split-required", depth, prodLoc, parentProdLoc }
    : { allow: true };
}

function assertBlobInput(input: FindCertifiedBlobInput): FindCertifiedBlobInput {
  return {
    repo: assertNonEmptyText(input.repo, "repo"),
    prRef: assertNonEmptyText(input.prRef, "prRef"),
    path: assertNonEmptyText(input.path, "path"),
    blobSha: assertNonEmptyText(input.blobSha, "blobSha"),
    depsFingerprint: assertNonEmptyText(input.depsFingerprint, "depsFingerprint"),
  };
}

export function recordCertifiedBlob(store: StateStore, input: CertifiedBlob): CertifiedBlob {
  const key = assertBlobInput(input);
  const verifiedHeadSha = assertNonEmptyText(input.verifiedHeadSha, "verifiedHeadSha");
  const createdAtMs = assertNonNegativeInt(input.createdAtMs, "createdAtMs");
  store.tx((db) => {
    db.prepare(`INSERT INTO certified_blobs(
        repo, pr_ref, path, blob_sha, deps_fingerprint, verified_head_sha, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(repo, pr_ref, path) DO UPDATE SET
        blob_sha=excluded.blob_sha, deps_fingerprint=excluded.deps_fingerprint,
        verified_head_sha=excluded.verified_head_sha, created_at_ms=excluded.created_at_ms`).run(
      key.repo,
      key.prRef,
      key.path,
      key.blobSha,
      key.depsFingerprint,
      verifiedHeadSha,
      createdAtMs,
    );
  });
  return { ...key, verifiedHeadSha, createdAtMs };
}

export function findCertifiedBlob(
  store: StateReader,
  input: FindCertifiedBlobInput,
): CertifiedBlob | undefined {
  const key = assertBlobInput(input);
  return store.read((db) => {
    const row = db
      .prepare(
        "SELECT * FROM certified_blobs WHERE repo=? AND pr_ref=? AND path=? AND blob_sha=? AND deps_fingerprint=?",
      )
      .get(key.repo, key.prRef, key.path, key.blobSha, key.depsFingerprint);
    return row === undefined ? undefined : toCertifiedBlob(row);
  });
}
