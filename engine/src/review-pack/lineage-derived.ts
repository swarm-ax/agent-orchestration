import * as ss from "../state-store/entry.ts";
import type { LineageMetrics, LineageRequest, LineageSection } from "./lineage-section.ts";

const unavail = (r: string, action: string): LineageSection => ({
  status: "unavailable",
  reason: r.replaceAll("\r", " ").replaceAll("\n", " "),
  action,
});
export function lineageDisabled(
  env: Readonly<Record<string, string | undefined>>,
): LineageSection | undefined {
  const res = ss.resolveLineageStorePath({ env, cwd: "/", stateDb: ss.DEFAULT_LINEAGE_DB_NAME });
  if (res.kind !== "off") return undefined;
  const py = res.reason === "python-engine";
  const who = py ? "AO_ENGINE" : "AO_LINEAGE or AO_DAEMON_STATE_STORE";
  const r = py
    ? "degraded mode (AO_ENGINE=python) skips state-store reads"
    : "lineage is disabled by environment";
  return unavail(r, `unset ${who} to read the state store`);
}
export function readDerivedLineage(
  req: LineageRequest,
  metrics: LineageMetrics,
  packPaths: readonly string[] | undefined,
  carryRule: string,
  inferAt: (stateDb: string) => LineageSection,
): LineageSection {
  const res = ss.resolveLineageStorePath();
  if (res.kind === "off") return unavail("no state store", "pass --state-db PATH");
  if (res.kind === "unsafe-dir") return unavail(res.cause, res.action);
  if (res.warning !== undefined) process.stderr.write(`${res.warning}\n`);
  const ck = ss.validateSnapshotFiles(res.path);
  if (ck === "missing" && res.derived) {
    const unsafeCount = packPaths
      ? new Set(packPaths.filter((p): boolean => !ss.isSafeRelativePath(p))).size
      : 0;
    const leftOut = unsafeCount > 0 ? [{ files: unsafeCount, reason: carryRule }] : [];
    const hasFiles = (packPaths?.length ?? 0) > 0;
    const carry = hasFiles ? { status: "checked" as const, certified: [], leftOut } : null;
    const guard = ss.evaluateLineageGuard({ depth: 0, prodLoc: metrics.effectiveLoc });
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
  if (ck !== "ok")
    return unavail("the state store cannot be opened", ss.LINEAGE_ACTIONS.unreadable);
  return inferAt(res.path);
}
