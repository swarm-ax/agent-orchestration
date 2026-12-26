import { preference } from "../../core/assets.ts";
import type { AssetsView } from "../../host/types.ts";
import { shown } from "../../supervision/text.ts";
import { checkStorage } from "../ledger/log-assets.ts";
import { deferNow } from "../selection/types.ts";
import { seconds, type Plan, type StatePrefixes } from "./board-plans.ts";
import { readLedger, type Evidence } from "./child-ledger.ts";
import { planRefs, type Child } from "./child-plans.ts";
import { writtenAsFloat } from "./extras-worktree.ts";

const ACTION =
  "read the child thread and plan; reprioritise it before the owner asks (pull a tooling fix ahead, split a PR, or stop and redesign)";
const REDESIGN_ACTION =
  "read the child thread and plan; caps keep closing its PRs: open or route to a redesign epic, not more patches " +
  "(old-path fixes only for security leaks or P1 landing blockers)";

export type ChildHealthConfig = Record<
  "window_hours" | "cap_closures" | "repeat_friction" | "escalations",
  number
>;

export type ChildHealthResult = { lines: string[]; action: string | null };
export type { Evidence };

/** A ledger or cell timestamp in microseconds; Python reads a number's text too. */
function micros(ts: unknown): number | undefined {
  if (ts === undefined || ts === null) return undefined;
  if (typeof ts !== "string") return deferNow("timestamp form needs Python");
  const at = seconds(ts);
  return at === undefined ? undefined : Math.round(at * 1e6);
}

function printed(child: Child, config: ChildHealthConfig, full: boolean) {
  const repeats = [...child.frictions]
    .filter(([, refs]) => refs.size >= config.repeat_friction)
    .map(([signature]) => signature)
    .sort();
  const caps = child.caps.size >= config.cap_closures;
  const alert = caps || repeats.length > 0 || child.escalations >= config.escalations;
  const cut = (value: string, limit: number) => (full ? value : shown(value, limit));
  const line =
    `child health: ${cut(child.thread, 60)} | plan ${cut(child.plan, 60)} | ` +
    `cap ${child.caps.size} | escalated ${child.escalated.size} | escalations ${child.escalations} | ` +
    `friction ${cut(repeats.join(", ") || "none", 100)} | ` +
    `items ${child.done} done, ${child.open} open` +
    (alert ? " | attention" : "");
  return { line, alert, caps };
}

export function summarize(
  plans: readonly Plan[],
  config: ChildHealthConfig,
  assets: AssetsView | undefined,
  folded: StatePrefixes | undefined,
  evidence: Evidence,
): ChildHealthResult {
  const raw = assets?.raw;
  if (raw !== undefined) {
    checkStorage(raw);
    if (writtenAsFloat(Object.keys(config).join("|"), evidence.assetsFile)) deferNow("float");
    if (preference(raw, "ledger.layout") === "split") deferNow("split ledger needs Python");
  }
  const now = micros(evidence.now) ?? deferNow("time needs Python");
  const recent = (ts: unknown): boolean => {
    const at = micros(ts);
    return at !== undefined && now - at >= 0 && now - at <= config.window_hours * 3600e6;
  };
  const found = planRefs(plans, raw, folded, recent);
  try {
    readLedger(found, assets, evidence, recent);
  } catch (error) {
    // The review and alias readers raise `Defer`, and a row Python would raise on a `TypeError`.
    if (error instanceof Error && ["Defer", "TypeError"].includes(error.constructor.name))
      deferNow(error.message);
    throw error;
  }
  const rows = found.children.map((child) => printed(child, config, evidence.full));
  const alerts = rows.filter((row) => row.alert);
  const advice = alerts.some((row) => row.caps) ? REDESIGN_ACTION : ACTION;
  return { lines: rows.map((row) => row.line), action: alerts.length > 0 ? advice : null };
}
