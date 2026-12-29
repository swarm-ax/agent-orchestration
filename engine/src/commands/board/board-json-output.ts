// Board pages use compact JSON. Published boards use a one-space indent. Both retain
// Python dict order, even for numeric keys, and the original numeric types of decisions.
import { PyFloat, PyInt } from "../landing/forge/py-json.ts";
import { deferNow } from "../selection/types.ts";
import type { Asked } from "./board-answers.ts";
import { decisionHistory } from "./board-decisions.ts";
import type { BoardProjection, BoardStatus } from "./board-view.ts";

export { decisionHistory };
type Row = BoardStatus["rows"][number];

type Pair = readonly [string, unknown];

function members(value: object): Pair[] {
  if (!(value instanceof Map))
    return Object.entries(value).filter(([, item]) => item !== undefined);
  const pairs: Pair[] = [];
  (value as ReadonlyMap<string, unknown>).forEach((item, key) => pairs.push([key, item]));
  return pairs;
}

function container(
  open: string,
  close: string,
  parts: string[],
  indent: string | undefined,
): string {
  if (parts.length === 0 || indent === undefined) return open + parts.join(",") + close;
  const line = "\n" + indent + " ";
  return open + line + parts.join("," + line) + "\n" + indent + close;
}

export class BoardFloatError extends Error {}

export function boardJsonOutput(value: unknown, indent?: string): string {
  if (value instanceof PyInt) return value.toString();
  if (value instanceof PyFloat) {
    if (Number.isFinite(value.value)) return value.toString();
    // Published files allow Infinity, compact JSON pages require finite values.
    if (indent !== undefined) return String(value.value);
    throw new BoardFloatError(
      `Out of range float values are not JSON compliant: ${value.toString()}`,
    );
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const next = indent === undefined ? undefined : indent + " ";
  if (Array.isArray(value)) {
    const items = value.map((item: unknown) => boardJsonOutput(item, next));
    return container("[", "]", items, indent);
  }
  const separator = indent === undefined ? ":" : ": ";
  const fields = members(value).map(
    ([key, item]) => JSON.stringify(key) + separator + boardJsonOutput(item, next),
  );
  return container("{", "}", fields, indent);
}

function boardItem(
  view: BoardStatus,
  row: Row,
  asked: Asked | undefined,
  effectiveState: string = row.state,
  lagging = false,
): Record<string, unknown> {
  const held = view.plan.held.has(row.id);
  const hold = view.plan.itemHolds?.get(row.id);
  const decisions = decisionHistory(row);
  const harnesses = new Map<string, string>();
  for (const tid of row.threads) {
    const tag = row.harnesses[tid];
    if (Object.hasOwn(row.harnesses, tid) && tag !== undefined) harnesses.set(tid, tag);
  }
  return {
    item: row.item,
    title: row.item,
    id: row.id,
    state: row.state,
    ref: row.ref,
    decision: row.decision,
    note: row.note ?? "",
    after: row.after,
    effective_state: effectiveState,
    group: lagging && row.group !== "needs-owner" ? "done" : row.group,
    lagging,
    readiness: held ? "blocked" : row.readiness,
    blockers: row.blockers,
    threads: row.threads,
    needs_owner: asked?.reuse === undefined ? row.needs : false,
    updated_at: row.updated === "" ? null : row.updated,
    ...(harnesses.size === 0 ? {} : { thread_harnesses: harnesses }),
    ...(hold === undefined ? {} : { hold }),
    ...(asked === undefined
      ? {}
      : {
          plan_path: view.path,
          decision_plans: [{ plan: view.plan, row }, ...asked.peers]
            .filter((peer) => !peer.plan.closed)
            .map((peer) => ({
              plan: peer.plan.slug,
              item: peer.row.id,
              ...(peer.plan.owner === null ? {} : { owner: peer.plan.owner }),
            })),
          ...(asked.reuse === undefined ? {} : { reuse_decision: asked.reuse }),
          ...(asked.earlier === undefined ? {} : { earlier_decision: asked.earlier }),
        }),
    ...(decisions.length === 0 ? {} : { decisions }),
  };
}

export function planTimestamp(mtime: number): string {
  const updated = new Date(Math.floor(mtime) * 1000);
  const year = updated.getUTCFullYear();
  if (!Number.isFinite(year) || year < 1 || year > 9999)
    deferNow("board JSON timestamp needs Python");
  return updated.toISOString().slice(0, 19) + "+00:00";
}

export function boardPlanData(
  view: BoardStatus,
  projection: BoardProjection,
): Record<string, unknown> {
  const { plan } = view;
  const lagging = projection.lagIdsByPlan?.get(plan.slug);
  return {
    plan: plan.slug,
    has_items: plan.rows !== undefined,
    last_updated_at: planTimestamp(plan.mtime),
    age_hours: new PyFloat(view.age),
    stale: view.stale,
    lag_count: lagging?.size ?? 0,
    owning_thread: plan.owner,
    forge_incomplete: projection.incompletePlans?.has(plan.slug) ?? false,
    nudge: projection.nudgeByPlan?.get(plan.slug) ?? null,
    ...(plan.holds.length === 0 ? {} : { holds: plan.holds }),
    items: view.rows.map((row) => {
      const lag = lagging?.has(row.id) === true;
      return boardItem(
        view,
        row,
        projection.asked.get(row),
        lag ? projection.donePrefix : row.state,
        lag,
      );
    }),
    threads: [],
  };
}
