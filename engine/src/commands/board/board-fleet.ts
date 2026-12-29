import { createHash } from "node:crypto";
import type { Plan } from "./board-plans.ts";

export type ExceptionKind = "idle-ready" | "blocked" | "needs-owner" | "pr-ejected" | "quota-held";
export type Exception = { id: string; kind: ExceptionKind; revision: string; action: string };
export type Lane = { id: string; exceptions: readonly Exception[] };
export type CursorState = { scope: string; healthy: number; seen: readonly string[] };
export type CursorStore = ReadonlyMap<string, CursorState>;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const kinds: readonly string[] = ["idle-ready", "blocked", "needs-owner", "pr-ejected", "quota-held"];
export const classifyFleetException = (value: string): ExceptionKind | undefined =>
  kinds.includes(value) ? (value as ExceptionKind) : undefined;
export function encodeFleetCursor(state: CursorState): string {
  return `f1-${hash(JSON.stringify([state.scope, state.healthy, [...state.seen].sort(compare)]))}`;
}
export function decodeFleetCursor(token: string, scope: string, store: CursorStore): CursorState | undefined {
  if (!/^f1-[a-f0-9]{64}$/.test(token)) return undefined;
  const state = store.get(token);
  return state?.scope === scope && encodeFleetCursor(state) === token ? state : undefined;
}
const safe = (s: string) => s.replace(/[\x00-\x1f\x7f]/g, " ").trim();
const size = (lines: readonly string[]) => Buffer.byteLength(lines.join("\n") + "\n");
/** The caller persists the returned state under its cursor for future invocations. */
export function formatFleetDigest(lanes: readonly Lane[], scope: string, store: CursorStore, since?: string) {
  const prior = since === undefined ? undefined : decodeFleetCursor(since, scope, store);
  const entries = lanes.flatMap((lane) => lane.exceptions.map((item) => ({ lane, item })))
    .sort((a, b) => compare(a.lane.id, b.lane.id) || compare(a.item.id, b.item.id) || compare(a.item.kind, b.item.kind));
  const fingerprint = ({ lane, item }: (typeof entries)[number]) => hash(JSON.stringify([lane.id, item.id, item.kind, item.revision, item.action]));
  const active = new Set(entries.map(fingerprint));
  const seen = new Set((prior?.seen ?? []).filter((id) => active.has(id)));
  const healthy = lanes.filter((lane) => lane.exceptions.length === 0).length;
  const lines: string[] = [];
  if (since !== undefined && prior === undefined) lines.push("warning: invalid or stale cursor | action: orch board --fleet");
  if (prior === undefined || prior.healthy !== healthy) lines.push(`healthy: ${healthy} lane(s)`);
  const pending = entries.filter((entry) => !seen.has(fingerprint(entry)));
  const state = (): CursorState => ({ scope, healthy, seen: [...seen].sort(compare) });
  let emitted = 0;
  for (const entry of pending) {
    const line = `${safe(entry.lane.id)}/${safe(entry.item.id)}: ${entry.item.kind} | action: ${safe(entry.item.action)}`;
    const rest = pending.length - emitted - 1;
    const overflow = rest ? [`+${rest} more exception(s) | action: orch board --full`] : [];
    if (!classifyFleetException(entry.item.kind) || !safe(entry.item.action) || lines.length + overflow.length + 2 > 25 || size([...lines, line, ...overflow, `cursor: ${encodeFleetCursor(state())}`]) >= 1024) continue;
    lines.push(line);
    seen.add(fingerprint(entry));
    emitted++;
  }
  if (emitted < pending.length) lines.push(`+${pending.length - emitted} more exception(s) | action: orch board --full`);
  const snapshot = state();
  const cursor = encodeFleetCursor(snapshot);
  lines.push(`cursor: ${cursor}`);
  return { text: lines.join("\n") + "\n", cursor, state: snapshot };
}

/** Ejection is an exact `ejected` or `pr-ejected` state or alert classification. */
export function classifyFleetLane(
  plan: Plan,
  alerts: readonly { plan: string; item: string; classification: string }[] = [],
): Lane {
  const exceptions: Exception[] = [];
  for (const row of plan.rows ?? []) {
    const priority = ["quota", "pr-ejected", "ejected", "stalled", "failed", "interrupted", "cancelled", "finished-unreported", "no-thread", "not open"];
    const alert = alerts.filter((value) => value.plan === plan.slug && value.item === row.id && priority.includes(value.classification)).sort((a, b) => priority.indexOf(a.classification) - priority.indexOf(b.classification))[0];
    const kind: ExceptionKind | undefined = row.needs === true || row.group === "needs-owner"
      ? "needs-owner"
      : alert?.classification === "quota" ? "quota-held"
      : /^(?:pr-ejected|ejected)$/i.test(row.state.trim()) || ["ejected", "pr-ejected"].includes(alert?.classification ?? "") ? "pr-ejected"
      : alert !== undefined || row.readiness === "blocked" || plan.held.has(row.id) || plan.paused ? "blocked"
      : row.readiness === "ready" && row.threads.length === 0 ? "idle-ready"
      : undefined;
    if (kind !== undefined) exceptions.push({ id: row.id, kind, action: "orch board --full", revision: JSON.stringify([row.state, row.readiness, row.needs, row.blockers, row.threads, row.ref, row.updated, alert]) });
  }
  return { id: plan.slug, exceptions };
}

export function buildFleetDigest(
  plans: readonly Plan[],
  alerts: readonly { plan: string; item: string; classification: string }[],
  scope: string,
  store: CursorStore,
  since?: string,
) {
  return formatFleetDigest(plans.filter((plan) => !plan.closed).map((plan) => classifyFleetLane(plan, alerts)), scope, store, since);
}
