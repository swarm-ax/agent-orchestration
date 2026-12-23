import { parseFlagsWith, type Flags, type Spec } from "../shared/argv.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { handoffText } from "./handoff-text.ts";
import { RULES } from "./hold.ts";
import { graphRows, heights, project, type GraphRow } from "./item-graph.ts";
import { jsonPage, requireHost, shown, type Host } from "./item-meta.ts";
import { locate, readPlan, type Plan, type PlansEnv } from "./plan-file.ts";
import { readRecords } from "./records.ts";
import { isClosed, itemsLayout } from "./table.ts";

const SPEC: Spec = { command: "item", valued: {}, switches: [], required: [] };
const CAP = 10;
const JSON_LIMIT = 16_384;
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
): { path: string; file: Plan; rows: GraphRow[]; flags: Flags; host: Host } | CommandResult {
  const flags = parseFlagsWith(RULES, { ...SPEC, switches }, rest);
  const host = requireHost(env, { policy: true, gates: false });
  const path = locate(env, plan) ?? deferNow("item mode");
  if (!isAbsent(`${path}.dispatch.json`)) deferNow("dispatch receipts present");
  const file = readPlan(path);
  if (file.span === undefined || isClosed(file))
    return refuse("use an open plan with a Current state section", flags.has("--json"));
  if (readRecords(file).records.size > 0) deferNow("pause records present");
  const layout = itemsLayout(file);
  if (layout !== undefined && (!layout.columns.has("id") || layout.rows.some((r) => !r.wide)))
    deferNow("unsupported Items table");
  const rows = layout === undefined ? [] : graphRows(layout);
  project(rows, host.folded);
  return { path, file, rows, flags, host };
}

/** `orch.py item ready <plan> [--json]`: the ready queue of a plain plan in a sandbox without receipts or pauses. */
export function runReady(plan: string, rest: readonly string[], env: PlansEnv): CommandResult {
  const queue = readQueue(plan, rest, env, ["--json"]);
  if ("status" in queue) return queue;
  const { path, rows, flags, host } = queue;
  const height = heights(rows);
  const ready = rows
    .filter((row) => row.readiness === "ready")
    .sort((a, b) => (height.get(b.id) ?? 0) - (height.get(a.id) ?? 0));
  if (flags.has("--json")) {
    const data = `{"plan":${compact(path)},"ready":${compact(ready.map((r) => ({ id: r.id, title: r.title, height: height.get(r.id) ?? 0 })))},"pending":[],"state_prefixes":${compact(host.prefixes)},"state_prefixes_folded":${compact(host.folded)}}`;
    const out = `{"schema":1,"ok":true,"decision":{"kind":"ok","code":0,"summary":"","next":null},"warnings":[],"data":${data},"truncated":false,"next_cursor":null}`;
    if (Buffer.byteLength(out + "\n") > JSON_LIMIT) deferNow("JSON page past the byte budget");
    return handled(0, [out]);
  }
  const lines = ready.map((row) => `ready: ${shown(row.id, 60)} ${handoffText(row.title)}`);
  const more = lines.length > CAP ? [`… ${lines.length - CAP} more (rerun with --full)`] : [];
  const decisions = [
    ...(ready.length > 0 ? ["select and prepare the next step for each listed ready item"] : []),
    ...(lines.length > CAP ? ["rerun with --full for remaining items"] : []),
  ];
  return handled(0, [
    ...lines.slice(0, CAP),
    ...more,
    `action: ${decisions.join("; then ") || "none"}`,
  ]);
}
