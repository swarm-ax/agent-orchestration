// Derived default lineage.db lookup for review-pack when --state-db is omitted (#617 S1b).
import * as ss from "../state-store/entry.ts";
import type { LineageMetrics, LineageRequest, LineageSection } from "./lineage-section.ts";

const unavail = (reason: string, action: string): LineageSection => ({
  status: "unavailable",
  reason: reason.replaceAll("\r", " ").replaceAll("\n", " "),
  action,
});

/** Enforces spec §1.1 rows 1-2 disable switches before either derived or explicit --state-db reads. */
export function lineageDisabled(
  env: Readonly<Record<string, string | undefined>>,
): LineageSection | undefined {
  const res = ss.resolveLineageStorePath({ env, cwd: process.cwd(), stateDb: "__check__" });
  if (res.kind !== "off") return undefined;
  const py = res.reason === "python-engine";
  return unavail(
    py
      ? "degraded mode (AO_ENGINE=python) skips state-store reads"
      : "lineage is disabled by environment",
    `${py ? "unset AO_ENGINE" : "unset AO_LINEAGE or AO_DAEMON_STATE_STORE"} to read the state store`,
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
  const res = ss.resolveLineageStorePath({ env: process.env, cwd: process.cwd() });
  if (res.kind === "off") return unavail("no state store", "pass --state-db PATH");
  if (res.kind === "unsafe-dir") return unavail(res.cause, res.action);
  if (res.warning !== undefined) process.stderr.write(`${res.warning}\n`);
  const ck = ss.validateSnapshotFiles(res.path);
  if (ck === "missing" && res.derived) {
    const sk = packPaths ? new Set(packPaths.filter((p) => !ss.isSafeRelativePath(p))).size : 0;
    const leftOut = sk > 0 ? [{ files: sk, reason: carryRule }] : [];
    const carry =
      (packPaths?.length ?? 0) > 0 ? { status: "checked" as const, certified: [], leftOut } : null;
    const guard = ss.evaluateLineageGuard({ depth: 0, prodLoc: metrics.effectiveLoc });
    const zero = { status: "inferred", depth: 0, epoch: 0, version: 1, round: 1 } as const;
    const nulls = { parentPrRef: null, parentProdLoc: null, convergence: null, split: null };
    return {
      ...zero,
      ...nulls,
      scopeRatchet: false,
      lineageId: `${req.repo}#${req.prRef}`,
      metrics,
      guard,
      carry,
    };
  }
  if (ck === "busy") return unavail("the state store is locked", ss.LINEAGE_ACTIONS.locked);
  if (ck !== "ok")
    return unavail("the state store cannot be opened", ss.LINEAGE_ACTIONS.unreadable);
  try {
    return inferAt(res.path);
  } catch (e) {
    const c = ss.classifyLineageOpenError(e);
    return unavail(c.cause, c.action);
  }
}
