// Derived default lineage.db lookup for review-pack when --state-db is omitted (#617 S1b).
import {
  classifyLineageOpenError,
  evaluateLineageGuard,
  isSafeRelativePath,
  LINEAGE_ACTIONS,
  resolveLineageStorePath,
  validateSnapshotFiles,
} from "../state-store/entry.ts";
import type { LineageMetrics, LineageRequest, LineageSection } from "./lineage-section.ts";

const unavailable = (reason: string, action: string): LineageSection => ({
  status: "unavailable",
  reason: reason.replaceAll("\r", " ").replaceAll("\n", " "),
  action,
});

/** Enforces spec §1.1 rows 1-2 disable switches before either derived or explicit --state-db reads. */
export function lineageDisabled(
  env: Readonly<Record<string, string | undefined>>,
): LineageSection | undefined {
  const res = resolveLineageStorePath({ env, cwd: process.cwd(), stateDb: "__check__" });
  if (res.kind !== "off") return undefined;
  return res.reason === "python-engine"
    ? unavailable(
        "degraded mode (AO_ENGINE=python) skips state-store reads",
        "unset AO_ENGINE to read the state store",
      )
    : unavailable(
        "lineage is disabled by environment",
        "unset AO_LINEAGE or AO_DAEMON_STATE_STORE to read the state store",
      );
}

/** Resolves the default lineage.db for review-pack; ENOENT on derived paths is silent v1 r1. */
export function readDerivedLineage(
  req: LineageRequest,
  metrics: LineageMetrics,
  packPaths: readonly string[] | undefined,
  carryRule: string,
  inferAt: (stateDb: string) => LineageSection,
): LineageSection {
  const res = resolveLineageStorePath({ env: process.env, cwd: process.cwd() });
  if (res.kind === "off") return unavailable("no state store", "pass --state-db PATH");
  if (res.kind === "unsafe-dir") return unavailable(res.cause, res.action);
  if (res.warning !== undefined) process.stderr.write(`${res.warning}\n`);
  const checked = validateSnapshotFiles(res.path);
  if (checked === "missing" && res.derived) {
    const sk =
      packPaths === undefined ? 0 : new Set(packPaths.filter((p) => !isSafeRelativePath(p))).size;
    const leftOut = sk > 0 ? [{ files: sk, reason: carryRule }] : [];
    const carry =
      packPaths === undefined || packPaths.length === 0
        ? null
        : { status: "checked" as const, certified: [], leftOut };
    const guard = evaluateLineageGuard({ depth: 0, prodLoc: metrics.effectiveLoc });
    return {
      status: "inferred",
      lineageId: `${req.repo}#${req.prRef}`,
      depth: 0,
      epoch: 0,
      version: 1,
      round: 1,
      scopeRatchet: false,
      parentPrRef: null,
      parentProdLoc: null,
      metrics,
      guard,
      convergence: null,
      split: null,
      carry,
    };
  }
  if (checked !== "ok")
    return unavailable("the state store cannot be opened", LINEAGE_ACTIONS.unreadable);
  try {
    return inferAt(res.path);
  } catch (e) {
    const c = classifyLineageOpenError(e);
    return unavailable(c.cause, c.action);
  }
}
