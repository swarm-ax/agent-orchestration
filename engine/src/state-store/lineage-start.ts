// Cross-PR lineage on the v4 state store: atomic infer + record for a closing PR, and the
// v2+ r1 Scope Ratchet start for a follow-up PR with another number. Degrades to "no lineage"
// with a reason under AO_NO_DAEMON=1, AO_ENGINE=python, or without a readable v4 store.
import type { DatabaseSync } from "node:sqlite";

import { pythonRegex } from "../parity/regex.ts";
import {
  inferLineage,
  recordPrLineage,
  type InferLineageInput,
  type LineageInference,
  type PrLineageEntry,
} from "./lineage.ts";
import { openStateReader, SchemaVersionError, type StateReader, type StateStore } from "./store.ts";

type Env = Readonly<Record<string, string | undefined>>;

const FULL_OID_RE = pythonRegex("^(?:[0-9a-f]{40}|[0-9a-f]{64})\\Z");

/** True for a full lowercase hex SHA-1 or SHA-256 object id (never an abbreviation). */
export function isFullOid(value: unknown): value is string {
  return typeof value === "string" && FULL_OID_RE.test(value);
}

export type NoLineageReason =
  | "daemon-disabled"
  | "python-engine"
  | "no-state-store"
  | "state-store-outdated"
  | "state-store-unsupported"
  | "state-store-unavailable";

const DETAILS: Readonly<Record<NoLineageReason, string>> = {
  "daemon-disabled":
    "AO_NO_DAEMON=1 turns cross-PR lineage and certified-blob carry-over off; unset it to use the state store",
  "python-engine":
    "AO_ENGINE=python turns cross-PR lineage and certified-blob carry-over off; unset it to use the state store",
  "no-state-store":
    "no state store is configured; cross-PR lineage and certified-blob carry-over need one",
  "state-store-outdated":
    "the state store predates the v4 lineage tables; open it once with a writer (the daemon) to migrate it",
  "state-store-unsupported":
    "the state store has an unknown or newer schema; upgrade the engine before reading lineage from it",
  "state-store-unavailable": "the state store could not be opened",
};

export type LineageAccess =
  | { readonly ok: true; readonly store: StateReader }
  | { readonly ok: false; readonly reason: NoLineageReason; readonly detail: string };

export type LineageStart =
  | {
      readonly status: "lineage";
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
  | {
      readonly status: "no-lineage";
      readonly reason: NoLineageReason;
      readonly detail: string;
      readonly depth: 0;
      readonly version: 1;
      readonly round: 1;
      readonly scopeRatchet: false;
    };

export type RecordInferredLineageInput = InferLineageInput & {
  /** Full object id of the head the PR closed at; certified blobs bind to it. */
  readonly closedHeadSha: string;
  readonly nowMs: number;
};

export type ScopeRatchetOptions = {
  readonly lineageDepth?: number;
  readonly scope?: string;
  readonly delta?: boolean;
  readonly blockOtherInDelta?: boolean;
};

function degradedReason(env: Env): NoLineageReason | undefined {
  if (env.AO_NO_DAEMON === "1") return "daemon-disabled";
  return env.AO_ENGINE === "python" ? "python-engine" : undefined;
}

function refuse(reason: NoLineageReason, cause?: unknown): LineageAccess {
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

function inTransaction(store: StateStore, db: DatabaseSync): StateStore {
  return {
    db,
    path: store.path,
    read<T>(fn: (connection: DatabaseSync) => T): T {
      return fn(db);
    },
    tx<T>(fn: (connection: DatabaseSync) => T): T {
      return fn(db);
    },
    close(): void {
      return undefined;
    },
  };
}

/**
 * Infers a closing PR's lineage from the persisted entries of other PRs and records it in one
 * write transaction, so concurrent writers serialize and each follow-up sees earlier ones.
 */
export function recordInferredLineage(
  store: StateStore,
  input: RecordInferredLineageInput,
): { readonly entry: PrLineageEntry; readonly inference: LineageInference } {
  if (!isFullOid(input.closedHeadSha))
    throw new RangeError("closedHeadSha must be a full lowercase hex object id");
  return store.tx((db) => {
    const view = inTransaction(store, db);
    const inference = inferLineage(view, input);
    const entry = recordPrLineage(view, {
      repo: input.repo,
      prRef: input.prRef,
      lineageId: inference.lineageId,
      depth: inference.depth,
      epoch: inference.epoch,
      closedHeadSha: input.closedHeadSha,
      prodFiles: input.prodFiles,
      ...(input.allFiles === undefined ? {} : { allFiles: input.allFiles }),
      prodLoc: input.prodLoc,
      linkedIssues: input.linkedIssues,
      nowMs: input.nowMs,
    });
    return { entry, inference };
  });
}

/**
 * Resolves where a PR's first review round starts. A PR that inherits a persisted lineage from
 * another PR number starts at v(depth + 1) r1 with the Scope Ratchet; without durable lineage
 * it starts at v1 r1 without it, and `reason` says why.
 */
export function resolveLineageStart(access: LineageAccess, input: InferLineageInput): LineageStart {
  if (!access.ok) {
    const { reason, detail } = access;
    return {
      status: "no-lineage",
      reason,
      detail,
      depth: 0,
      version: 1,
      round: 1,
      scopeRatchet: false,
    };
  }
  const inference = inferLineage(access.store, input);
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
  const depth = options.lineageDepth;
  const lineage =
    options.scope !== "merge-resolution" &&
    typeof depth === "number" &&
    Number.isSafeInteger(depth) &&
    depth >= 1;
  const ratchet = options.delta === true || options.scope === "delta" || lineage;
  const other = result.other;
  if (!ratchet || options.blockOtherInDelta === true || other === undefined) return result;
  delete result.other;
  result["follow-up"] = (result["follow-up"] ?? 0) + other;
  return result;
}
