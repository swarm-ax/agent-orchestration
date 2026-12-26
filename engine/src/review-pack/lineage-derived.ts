// Derived default lineage.db lookup for review-pack when --state-db is omitted (#617 S1b).
import * as ss from "../state-store/entry.ts";
import type { LineageMetrics, LineageRequest, LineageSection } from "./lineage-section.ts";

const unavail = (r: string, action: string): LineageSection => ({
  status: "unavailable",
  reason: r.replaceAll("\r", " ").replaceAll("\n", " "),
  action,
});
/** Enforces spec §1.1 rows 1-2 disable switches before either derived or explicit --state-db reads. */
export function lineageDisabled(
  env: Readonly<Record<string, string | undefined>>,
): LineageSection | undefined {
  const res = ss.resolveLineageStorePath({ env, cwd: process.cwd(), stateDb: "__check__" });
  if (res.kind !== "off") return undefined;
  const py = res.reason === "python-engine";
  const who = py ? "AO_ENGINE" : "AO_LINEAGE or AO_DAEMON_STATE_STORE";
  const r = py
    ? "degraded mode (AO_ENGINE=python) skips state-store reads"
    : "lineage is disabled by environment";
  return unavail(r, `unset ${who} to read the state store`);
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
    const okP = (packPaths?.length ?? 0) > 0;
    const carry = okP ? { status: "checked" as const, certified: [], leftOut } : null;
    const guard = ss.evaluateLineageGuard({ depth: 0, prodLoc: metrics.effectiveLoc });
    const z = { status: "inferred" as const, depth: 0, epoch: 0, version: 1, round: 1 as const };
    const n = { scopeRatchet: false, parentPrRef: null, parentProdLoc: null, convergence: null };
    const lineageId = `${req.repo}#${req.prRef}`;
    return { ...z, ...n, split: null, lineageId, metrics, guard, carry };
  }
  const L = ss.LINEAGE_ACTIONS;
  const e = ck === "busy" ? ["is locked", L.locked] : ["cannot be opened", L.unreadable];
  if (ck !== "ok") return unavail(`the state store ${e[0]}`, e[1] as string);
  try {
    return inferAt(res.path);
  } catch (e2) {
    const { cause, action } = ss.classifyLineageOpenError(e2);
    return unavail(cause, action);
  }
}
