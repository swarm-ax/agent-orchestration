// `_priority` and `_summarize_issue_flow`. A summary has the shape the forge cache stores.
import { issueFields } from "../../backlog/config.ts";
import { UnsupportedBacklog } from "../../backlog/identity.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseInstant } from "../../supervision/text.ts";
import { isDict, isList, type PyJson, type PyObject } from "../landing/forge/py-json.ts";
import { deferNow } from "../shared/result.ts";

export const DAY_MICROS = 86_400_000_000;
export const EPOCH_ORDINAL = 719_163;
const LABEL = pythonRegex(String.raw`^(?:priority[\s:/_-]+)?(p[0-3])\Z`, "i");
const WEEK_DATE = pythonRegex("^[0-9]{4}-?W");

function bodyPriority(body: PyJson | undefined): string | undefined {
  try {
    return issueFields(body).get("priority");
  } catch (error) {
    if (error instanceof UnsupportedBacklog) return deferNow(error.message);
    throw error;
  }
}

export function priority(node: PyObject): string | null {
  const field = bodyPriority(node.get("body"));
  if (field !== undefined) return field.toUpperCase();
  const labels = node.has("labels") ? node.get("labels") : [];
  if (!isList(labels)) return null;
  const found = new Set<string>();
  for (const label of labels) {
    if (typeof label !== "string") continue;
    // Python's IGNORECASE also matches the dotted and dotless i.
    const match = LABEL.exec(strip(label).replaceAll("ı", "i").replaceAll("İ", "i"));
    if (match !== null) found.add((match[1] ?? "").toUpperCase());
  }
  return found.size === 1 ? ([...found][0] ?? null) : null;
}

export function stampMicros(value: PyJson | undefined): number | undefined {
  if (typeof value !== "string") return undefined;
  if (WEEK_DATE.test(value)) deferNow("an ISO week date needs Python");
  const instant = parseInstant(value.replaceAll("Z", "+00:00"));
  if (instant === undefined || !instant.offset) return undefined;
  if (!Number.isSafeInteger(instant.micros)) deferNow("a timestamp out of range needs Python");
  return instant.micros;
}

type Event = "opened" | "closed" | "open";
type Counts = Map<string, PyJson>;
type Flow = {
  totals: Counts;
  byPriority: Map<string, Counts>;
  priorities: Map<string, PyJson>;
  perDay: Map<number, number>;
  now: number;
};

function bump(counts: Counts, event: Event): void {
  const past = counts.get(event);
  counts.set(event, (typeof past === "number" ? past : 0) + 1);
}

function count(flow: Flow, label: string | null, event: Event): void {
  bump(flow.totals, event);
  if (label === null) return;
  const counts: Counts = flow.byPriority.get(label) ?? new Map();
  flow.byPriority.set(label, counts);
  flow.priorities.set(label, counts);
  bump(counts, event);
}

function addIssue(flow: Flow, raw: PyJson): boolean {
  const node: PyObject = isDict(raw) ? raw : new Map();
  const created = stampMicros(node.get("created_at"));
  const closed = stampMicros(node.get("closed_at"));
  const state = node.get("state");
  if (created === undefined || (state !== "open" && state !== "closed")) return false;
  if (state === "closed" && (closed === undefined || closed < created)) return false;
  if (created > flow.now) return true;
  const label = priority(node);
  const events: [Event, number | undefined][] = [
    ["opened", created],
    ["closed", state === "closed" ? closed : undefined],
  ];
  for (const [event, at] of events) {
    if (at === undefined || at > flow.now) continue;
    const day = Math.floor(at / DAY_MICROS);
    flow.perDay.set(day, (flow.perDay.get(day) ?? 0) + (event === "opened" ? 1 : -1));
    if (at >= flow.now - 7 * DAY_MICROS) count(flow, label, event);
  }
  if (state === "open" || (closed ?? 0) > flow.now) count(flow, label, "open");
  return true;
}

export function summarizeIssueFlow(
  issues: readonly PyJson[] | undefined,
  now: number,
): PyObject | undefined {
  if (issues === undefined) return undefined;
  const flow: Flow = {
    totals: new Map(),
    byPriority: new Map(),
    priorities: new Map(),
    perDay: new Map(),
    now,
  };
  if (!issues.every((issue) => addIssue(flow, issue))) return undefined;
  const today = Math.floor(now / DAY_MICROS);
  let streak = 0;
  while (today + EPOCH_ORDINAL - streak > 1 && (flow.perDay.get(today - streak - 1) ?? 0) > 0) {
    streak++;
  }
  return new Map<string, PyJson>([
    ["totals", flow.totals],
    ["priorities", flow.priorities],
    ["streak", streak],
  ]);
}
