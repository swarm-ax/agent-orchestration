import { pythonRegex } from "../../parity/regex.ts";
import { parseFlagsWith, type Spec } from "../shared/argv.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { RULES } from "./hold.ts";
import { graphRows, heights, project } from "./item-graph.ts";
import { shown } from "./item-meta.ts";
import { locate, readPlan, requireSandbox, type PlansEnv } from "./plan-file.ts";
import { readRecords } from "./records.ts";
import { isClosed, itemsLayout, STATES } from "./table.ts";

const SPEC: Spec = { command: "item", valued: {}, switches: ["--json"], required: [] };
const CAP = 10;
const JSON_LIMIT = 16_384;
// A title `_handoff_text` leaves as it is: plain words and none of the shapes it redacts.
const PLAIN = pythonRegex(String.raw`^[A-Za-z0-9 .,/()#+_-]*\Z`);
const REDACTED = pythonRegex(
  String.raw`pass|pwd|secret|token|key|credential|cookie|session|auth|bearer|gh[pousr]_|github_pat_|sk-|xox|akia|aiza|glpat|xapp|hooks\.slack|begin|[A-Za-z0-9+/_=-]{20}`,
  "i",
);
const compact = (value: unknown): string => JSON.stringify(value);
const prefixes = compact(Object.fromEntries(STATES));

/** The refusal as the oracle prints it: a line, or under `--json` an `ok: false` schema-1 page. */
function refuse(advice: string, json: boolean): CommandResult {
  if (!json) return handled(1, [`action: ${advice}`]);
  const decision = compact({ kind: "action", code: 1, summary: advice, next: advice });
  return handled(1, [
    `{"schema":1,"ok":false,"decision":${decision},"warnings":[],"data":{},"truncated":false,"next_cursor":null}`,
  ]);
}

function handoffText(title: string): string {
  if (!PLAIN.test(title) || REDACTED.test(title)) deferNow("title needs the redaction rules");
  return shown(title, 155);
}

/** `orch.py item ready <plan> [--json]`: the ready queue of a plain plan in a sandbox without receipts or pauses. */
export function runReady(plan: string, rest: readonly string[], env: PlansEnv): CommandResult {
  const flags = parseFlagsWith(RULES, SPEC, rest);
  requireSandbox(env, true);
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
  project(rows);
  const height = heights(rows);
  const ready = rows
    .filter((row) => row.readiness === "ready")
    .sort((a, b) => (height.get(b.id) ?? 0) - (height.get(a.id) ?? 0));
  if (flags.has("--json")) {
    const data = `{"plan":${compact(path)},"ready":${compact(ready.map((r) => ({ id: r.id, title: r.title, height: height.get(r.id) ?? 0 })))},"pending":[],"state_prefixes":${prefixes},"state_prefixes_folded":${prefixes}}`;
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
