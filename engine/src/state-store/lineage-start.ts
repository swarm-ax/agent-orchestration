// Cross-PR lineage on the v4 state store: atomic infer + record for a closing PR, and the
// v2+ r1 Scope Ratchet start for a follow-up PR with another number. Degrades to "no lineage"
// with a reason under AO_NO_DAEMON=1, AO_ENGINE=python, or without a readable v4 store.
// Incarnation design and case table: the B3a pull request description (#1481).
import crypto from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import { pythonRegex } from "../parity/regex.ts";
import {
  inferLineage,
  listRecentPrLineage,
  recordPrLineage,
  type InferLineageInput,
  type LineageInference,
  type PrLineageEntry,
} from "./lineage.ts";
import {
  openStateReader,
  readCount,
  SchemaVersionError,
  type StateReader,
  type StateStore,
} from "./store.ts";

type Env = Readonly<Record<string, string | undefined>>;
export type Row = Record<string, SQLOutputValue>;
type State = { readonly head: string; readonly mark: string };

const FULL_OID_RE = pythonRegex("^(?:[0-9a-f]{40}|[0-9a-f]{64})\\Z");
const KEY_RE = pythonRegex("^~[0-9a-f]{32}\\Z");
const SEQ = "SELECT rowid AS seq, closed_head_sha FROM pr_lineage WHERE repo = ? AND pr_ref = ?";
/** verified_head_sha marks of a pending and a void certification (state table: B3b). */
export const PENDING = "?";
const VOID = "!";
const STATE_RE = pythonRegex("^([0-9a-f]{40}|[0-9a-f]{64})([?!]|~[0-9a-f]{32})\\Z");
const CERTS = "SELECT rowid, verified_head_sha AS v FROM certified_blobs WHERE repo=? AND pr_ref=?";
const SETTLE = "UPDATE certified_blobs SET verified_head_sha = ? WHERE rowid = ?";
const V1_R1 = { depth: 0, version: 1, round: 1, scopeRatchet: false } as const;
const ADMITTED = "CREATE TEMP TABLE pr_lineage AS SELECT * FROM main.pr_lineage WHERE rowid < ?";

/** True for a full lowercase hex SHA-1 or SHA-256 object id (never an abbreviation). */
export function isFullOid(value: unknown): value is string {
  return typeof value === "string" && FULL_OID_RE.test(value);
}

/** The one reading of a verified_head_sha (B3b): head OID and `?`, `!` or `~key`, else legacy. */
export function stateOf(verified: unknown): State | undefined {
  const match = typeof verified === "string" ? STATE_RE.exec(verified) : null;
  return match === null ? undefined : { head: match[1] ?? "", mark: match[2] ?? "" };
}

/** True for an incarnation key allocated by recordInferredLineage (never a derived id). */
export function isIncarnationKey(value: string): boolean {
  return KEY_RE.test(value);
}

/** The heads of a PR's pending or sealed certifications, read-only; void and legacy ones are not. */
export function certifiedHeads(store: StateReader, repo: string, prRef: string): Set<string> {
  return store.read((db) => {
    const heads = new Set<string>();
    for (const { v } of db.prepare(CERTS).all(repo, prRef)) {
      const state = stateOf(v);
      if (state !== undefined && (state.mark === PENDING || isIncarnationKey(state.mark)))
        heads.add(state.head);
    }
    return heads;
  });
}

const DETAILS = {
  "daemon-disabled": "AO_NO_DAEMON=1 turns cross-PR lineage off; unset it to use the store",
  "python-engine": "AO_ENGINE=python turns cross-PR lineage off; unset it to use the store",
  "no-state-store": "no state store is configured; cross-PR lineage needs one",
  "state-store-outdated":
    "the state store predates the v4 lineage tables; open it once with a writer (the daemon) to migrate it",
  "state-store-unsupported": "the store schema is unknown or newer; upgrade the engine",
  "state-store-unavailable": "the state store could not be opened",
  "state-store-error": "reading lineage from the state store failed; check or rebuild it",
} as const;

export type NoLineageReason = keyof typeof DETAILS;

/** Why cross-PR lineage is off, with the next action in `detail`. */
export type Refusal = {
  readonly ok: false;
  readonly reason: NoLineageReason;
  readonly detail: string;
};

export type LineageAccess = { readonly ok: true; readonly store: StateReader } | Refusal;

export type LineageStart =
  | {
      readonly status: "lineage";
      /** The inherited incarnation key; a root has inferLineage's provisional id, never a key. */
      readonly lineageId: string;
      readonly depth: number;
      readonly epoch: number;
      /** Review version of the first round: lineage depth + 1 (v1 for a root PR). */
      readonly version: number;
      readonly round: 1;
      /** True from v2 on: `other` findings project as `follow-up` (see applyScopeRatchet). */
      readonly scopeRatchet: boolean;
      readonly parent?: PrLineageEntry;
    }
  | ({ readonly status: "no-lineage" } & Omit<Refusal, "ok"> & typeof V1_R1);

export type RecordInferredLineageInput = InferLineageInput & {
  /** Full object id of the head the PR closed at. */
  readonly closedHeadSha: string;
  readonly nowMs: number;
};

export type ScopeRatchetOptions = {
  readonly lineageDepth?: number;
  readonly scope?: string;
  readonly delta?: boolean;
  readonly blockOtherInDelta?: boolean;
};

/** Turns any store read failure into a visible fail-closed refusal. */
export function storeError(error: unknown): Refusal {
  return refuse("state-store-error", error);
}

function degradedReason(env: Env): NoLineageReason | undefined {
  if (env.AO_NO_DAEMON === "1") return "daemon-disabled";
  return env.AO_ENGINE === "python" ? "python-engine" : undefined;
}

function refuse(reason: NoLineageReason, cause?: unknown): Refusal {
  const suffix = cause instanceof Error ? `: ${cause.message}` : "";
  return { ok: false, reason, detail: DETAILS[reason] + suffix };
}

/** Wraps an open store, or reports why cross-PR lineage is off (`AO_NO_DAEMON=1`, no store). */
export function lineageAccess(
  store: StateReader | undefined,
  env: Env = process.env,
): LineageAccess {
  const reason = degradedReason(env);
  if (reason !== undefined) return refuse(reason);
  return store === undefined ? refuse("no-state-store") : { ok: true, store };
}

/**
 * Opens a read-only lineage view. A store older than the running schema (v3) is reported as
 * outdated, and a newer or unknown one as unsupported, so neither is misread. The caller closes
 * `store` on success.
 */
export function openLineageReader(path: string | undefined, env: Env = process.env): LineageAccess {
  const reason = degradedReason(env);
  if (reason !== undefined) return refuse(reason);
  if (path === undefined || path === "") return refuse("no-state-store");
  try {
    return { ok: true, store: openStateReader(path) };
  } catch (error) {
    if (!(error instanceof SchemaVersionError)) return refuse("state-store-unavailable", error);
    return refuse(
      error.found < error.expected ? "state-store-outdated" : "state-store-unsupported",
    );
  }
}

function runInline<T>(db: DatabaseSync, fn: (connection: DatabaseSync) => T): T {
  return fn(db);
}

function inTransaction(db: DatabaseSync, path: string): StateStore {
  const inline = runInline.bind(undefined, db) as StateStore["tx"];
  return { db, path, read: inline, tx: inline, close: () => undefined };
}

/** A PR's row (`seq` = its rowid, set at its first close), or undefined before it first closes. */
export function rowOf(db: DatabaseSync, repo: string, prRef: string): Row | undefined {
  return db.prepare(SEQ).get(repo, prRef);
}

/** inferAdmitted's rule for donors: a PR with a row takes only from PRs recorded before it. */
export function precedes(candidate: SQLOutputValue | undefined, own: Row | undefined): boolean {
  return own === undefined || readCount(candidate, "rowid") < readCount(own.seq, "rowid");
}

/**
 * inferLineage under the one admission rule, inside `db`'s transaction: a PR that already has a
 * row builds only on PRs first recorded before it (lower rowid), so no PR builds on its own
 * descendant. Inference runs as if later rows did not exist: a TEMP table shadows pr_lineage,
 * so every match, best match and epoch parent is admissible on the start and closing paths.
 * It is dropped before returning; on a throw, the caller's rollback drops it.
 */
function inferAdmitted(db: DatabaseSync, path: string, input: InferLineageInput, own?: Row) {
  const read = runInline.bind(undefined, db) as StateReader["read"];
  const view: StateReader = { db, path, read, close: () => undefined };
  if (own === undefined) return inferLineage(view, input);
  db.prepare(ADMITTED).run(readCount(own.seq, "rowid"));
  const inferred = inferLineage(view, input);
  db.exec("DROP TABLE temp.pr_lineage");
  return inferred;
}

/** A fresh incarnation key from the CSPRNG; the closing aborts if any row already has it. */
function allocateKey(db: DatabaseSync): string {
  const key = `~${crypto.randomBytes(16).toString("hex")}`;
  if (db.prepare("SELECT 1 AS hit FROM pr_lineage WHERE lineage_id = ?").get(key) !== undefined)
    throw new Error("lineage key collision; retry recordInferredLineage");
  return key;
}

/**
 * Infers a closing PR's lineage (under the admission rule) and records it in one write
 * transaction, so concurrent writers serialize. Replaying a stored closing (same repo, PR and
 * head) writes nothing and returns the record without `inference`. A root gets a fresh random
 * incarnation key, so a reused number never joins old work; a follow-up adopts its parent's key.
 * It also seals the PR's pending certifications verified at this head with its key (void
 * without an allocated key) and voids the rest for good; a replay settles nothing.
 */
export function recordInferredLineage(
  store: StateStore,
  input: RecordInferredLineageInput,
): { readonly entry: PrLineageEntry; readonly inference?: LineageInference } {
  if (!isFullOid(input.closedHeadSha))
    throw new RangeError("closedHeadSha must be a full lowercase hex object id");
  return store.tx((db): ReturnType<typeof recordInferredLineage> => {
    const view = inTransaction(db, store.path);
    const own = rowOf(db, input.repo, input.prRef);
    const replay =
      own?.closed_head_sha === input.closedHeadSha
        ? listRecentPrLineage(
            { db, path: view.path, read: (fn) => view.read(fn), close: () => view.close() },
            input.repo,
            0,
          ).find((row) => row.prRef === input.prRef)
        : undefined;
    if (replay !== undefined) return { entry: replay };
    const inferred = inferAdmitted(db, store.path, input, own);
    const lineageId = inferred.parent === undefined ? allocateKey(db) : inferred.lineageId;
    const inference = { ...inferred, lineageId };
    const { depth, epoch } = inference;
    const entry = recordPrLineage(view, { ...input, lineageId, depth, epoch });
    const head = input.closedHeadSha;
    const sealed = head + (isIncarnationKey(lineageId) ? lineageId : VOID);
    const settle = db.prepare(SETTLE);
    for (const { rowid, v } of db.prepare(CERTS).all(input.repo, input.prRef)) {
      const state = stateOf(v);
      if (state?.mark === PENDING)
        settle.run(state.head === head ? sealed : state.head + VOID, readCount(rowid, "rowid"));
    }
    return { entry, inference };
  });
}

const PENDING_ROWS = `SELECT pr_ref, verified_head_sha AS v, MAX(created_at_ms) AS ts
  FROM certified_blobs WHERE repo = ? AND verified_head_sha LIKE '%?' AND pr_ref <> ?
  GROUP BY pr_ref, v ORDER BY ts DESC LIMIT ?`;

export type PendingLineagePr = { readonly prRef: string; readonly head: string };

/** The PRs other than `excludePrRef` with pending certifications, newest first, one row per PR
 *  with its newest pending head, out of at most `limit` (PR, head) rows. */
export function listPendingLineagePrs(
  reader: StateReader,
  repo: string,
  excludePrRef: string,
  limit: number,
): PendingLineagePr[] {
  return reader.read((db) => {
    const found = new Map<string, PendingLineagePr>();
    for (const { pr_ref: prRef, v } of db.prepare(PENDING_ROWS).all(repo, excludePrRef, limit)) {
      const state = stateOf(v);
      if (typeof prRef === "string" && state !== undefined && !found.has(prRef))
        found.set(prRef, { prRef, head: state.head });
    }
    return [...found.values()];
  });
}

/** recordInferredLineage for a merge found after the fact: in the same write transaction, a PR
 *  that already closed at another head (a redesign) keeps that closing and its lineage id. */
export function recordMergedLineage(store: StateStore, input: RecordInferredLineageInput): void {
  store.tx((db): unknown => {
    const own = rowOf(db, input.repo, input.prRef);
    if (own === undefined || own.closed_head_sha === input.closedHeadSha)
      recordInferredLineage(inTransaction(db, store.path), input);
    return undefined;
  });
}

function noLineage({ reason, detail }: Omit<Refusal, "ok">): LineageStart {
  return { status: "no-lineage", reason, detail, ...V1_R1 };
}

/**
 * Resolves where a PR's first review round starts. A PR that inherits a persisted lineage from
 * another PR number starts at v(depth + 1) r1 with the Scope Ratchet; without durable lineage,
 * or when any store read fails (including invalid input), it starts at v1 r1 without it, and
 * `reason` says why. It never throws.
 */
export function resolveLineageStart(access: LineageAccess, input: InferLineageInput): LineageStart {
  let inference: LineageInference;
  try {
    if (!access.ok) return noLineage(access);
    const { store } = access;
    inference = store.read((db) =>
      inferAdmitted(db, store.path, input, rowOf(db, input.repo, input.prRef)),
    );
  } catch (error) {
    return noLineage(storeError(error));
  }
  return {
    status: "lineage",
    lineageId: inference.lineageId,
    depth: inference.depth,
    epoch: inference.epoch,
    version: inference.depth + 1,
    round: 1,
    scopeRatchet: inference.depth >= 1,
    ...(inference.parent === undefined ? {} : { parent: inference.parent }),
  };
}

/** Projects `other` findings as `follow-up` in delta rounds and from lineage v2 on. */
export function applyScopeRatchet(
  findingClasses: Readonly<Record<string, number>>,
  options: ScopeRatchetOptions,
): Record<string, number> {
  const result = { ...findingClasses };
  const depth = options.lineageDepth ?? 0;
  const lineage = options.scope !== "merge-resolution" && Number.isSafeInteger(depth) && depth >= 1;
  const ratchet = options.delta === true || options.scope === "delta" || lineage;
  const other = result.other;
  if (!ratchet || options.blockOtherInDelta === true || other === undefined) return result;
  delete result.other;
  result["follow-up"] = (result["follow-up"] ?? 0) + other;
  return result;
}
