import { parseFlagsWith, type Flags, type Spec } from "../shared/argv.ts";
import { handled, type CommandResult } from "../shared/result.ts";
import { handoffText } from "./handoff-text.ts";
import { holdRules } from "./hold-args.ts";
import { graphRows, heights, project, type GraphRow } from "./item-graph.ts";
import { jsonPage, shown } from "./item-meta.ts";
import { locateItem, viewPlan, type Plan, type PlansEnv } from "./plan-file.ts";
import { readHost, show, type ReadHost } from "./read-host.ts";
import {
  holdOf,
  openRequests,
  pauseMatcher,
  readRecords,
  type Records,
  type Request,
} from "./records.ts";
import { isClosed, itemsLayout, stateKind, type Layout } from "./table.ts";

const SPEC: Spec = { command: "item", valued: {}, switches: [], required: [] };
const CAP = 10;
const JSON_LIMIT = 16_384;
const queuePage = (data: string): string => {
  const prefix = '{"schema":1,"ok":true,"decision":{"kind":"ok","code":0,"summary":"","next":null}';
  const full = `${prefix},"warnings":[],"data":${data},"truncated":false,"next_cursor":null}`;
  return Buffer.byteLength(full + "\n") <= JSON_LIMIT
    ? full
    : `${prefix},"warnings":["rerun with --fields or a larger --limit for omitted data"],"data":{},"truncated":true,"next_cursor":null}`;
};
const compact = (value: unknown): string => JSON.stringify(value);

/** The refusal as the oracle prints it: a line, or under `--json` an `ok: false` schema-1 page. */
function refuse(advice: string, json: boolean): CommandResult {
  return handled(1, [json ? jsonPage(false, advice, "{}") : `action: ${advice}`]);
}

/** The Items rows of the open plan an `item` mode reads, or the refusal the oracle prints. */
export function readQueue(
  plan: string,
  rest: readonly string[],
  env: PlansEnv,
  switches: readonly string[],
  valued: Spec["valued"] = {},
):
  | {
      path: string;
      file: Plan;
      rows: GraphRow[];
      flags: Flags;
      host: ReadHost;
      layout: Layout | undefined;
      paused: Records;
      heldIds: ReadonlyMap<string, string>;
      pending: Request[];
    }
  | CommandResult {
  const spec: Spec = { ...SPEC, valued, switches, lastWins: [...switches, ...Object.keys(valued)] };
  const flags = parseFlagsWith(holdRules(env), spec, rest);
  const host = readHost(env);
  const path = locateItem(env, plan);
  if (path === undefined)
    return refuse(
      "use a readable plan file and grant write access for item updates",
      flags.has("--json"),
    );
  const file = viewPlan(path);
  if (file.span === undefined || isClosed(file))
    return refuse("use an open plan with a Current state section", flags.has("--json"));
  const layout = itemsLayout(file, true);
  return {
    path,
    file,
    flags,
    host,
    layout,
    ...projectQueue(file, layout, host, openRequests(path), flags.has("--json")),
  };
}

function projectQueue(
  file: Plan,
  layout: Layout | undefined,
  host: ReadHost,
  requests: Request[],
  json = false,
) {
  const rows = layout === undefined ? [] : graphRows(layout);
  project(rows, host.folded);
  const { records: paused } = readRecords(file, json);
  const matchPause = pauseMatcher(file, layout, paused);
  const heldIds = new Map<string, string>();
  for (const row of rows) {
    const scope = matchPause(row.id);
    if (scope !== undefined) heldIds.set(row.id, scope);
  }
  const closed = new Set(
    rows
      .filter((r) => stateKind(r.state, host.folded) === "done" || heldIds.has(r.id))
      .map((r) => r.id),
  );
  const pending = requests.filter((request) => !closed.has(request.item));
  return { rows, paused, heldIds, pending };
}

/** `orch.py item ready <plan> [--json]`: the ready queue of a plain plan. */
export function runReady(plan: string, rest: readonly string[], env: PlansEnv): CommandResult {
  const queue = readQueue(plan, rest, env, ["--json"]);
  if ("status" in queue) return queue;
  const { path, rows, flags, host, paused, heldIds, pending } = queue;
  const { height, ready } = readyRows(rows, heldIds, pending);
  if (flags.has("--json")) {
    const data = `{"plan":${compact(path)},"ready":${compact(ready.map((r) => ({ id: r.id, title: r.title, height: height.get(r.id) ?? 0 })))},"pending":${compact(pending.map((r) => ({ request: r.key, item: r.item, step: r.step })))},"state_prefixes":${compact(host.prefixes)},"state_prefixes_folded":${compact(host.folded)}}`;
    return show(env, [queuePage(data)]);
  }
  return show(env, queueLines(path, paused, pending, ready.map(readyLine)));
}

function readyRows(rows: GraphRow[], heldIds: ReadonlyMap<string, string>, pending: Request[]) {
  const height = heights(rows);
  const reserved = new Set(pending.map((request) => request.item));
  const ready = rows
    .filter((row) => row.readiness === "ready" && !reserved.has(row.id) && !heldIds.has(row.id))
    .sort((a, b) => (height.get(b.id) ?? 0) - (height.get(a.id) ?? 0));
  return { height, ready };
}

const readyLine = (row: GraphRow) => `ready: ${shown(row.id, 60)} ${handoffText(row.title)}`;

export function advance(
  host: ReadHost,
  file: Plan,
  layout: Layout,
  requests: Request[],
  reserve: ((row: GraphRow) => string[]) | undefined,
): string[] {
  const { rows, paused, heldIds, pending } = projectQueue(file, layout, host, requests);
  const { ready } = readyRows(rows, heldIds, pending);
  return queueLines(
    file.path,
    paused,
    pending,
    reserve ? ready.flatMap(reserve) : ready.map(readyLine),
    reserve !== undefined,
  );
}

function queueLines(
  path: string,
  paused: Records,
  pending: Request[],
  ready: string[],
  report = false,
): string[] {
  const lines = [
    ...pending.map(
      (r) => `reconcile: ${shown(r.item, 60)} --dispatch ${shown(r.step, 80)} request ${r.key}`,
    ),
    ...ready,
  ];
  const more = lines.length > CAP ? [`… ${lines.length - CAP} more (rerun with --full)`] : [];
  const scopes = paused.has("plan") ? ["plan"] : [...paused.keys()];
  const decisions = [
    ...scopes.map((key) => holdOf(path, key)),
    ...(pending.length > 0 ? ["reconcile the listed dispatch requests"] : []),
    ...(ready.length > 0
      ? [
          report
            ? "select the next step and run its listed reservation"
            : "select and prepare the next step for each listed ready item",
        ]
      : []),
    ...(report ? ["run the listed report commands"] : []),
    ...(lines.length > CAP ? ["rerun with --full for remaining items"] : []),
  ];
  return [...lines.slice(0, CAP), ...more, `action: ${decisions.join("; then ") || "none"}`];
}
