import { runPlan } from "../../commands-plans/entry.ts";
import { utf8Io } from "../../host/text.ts";
import { parseFlagsWith, type Spec } from "../shared/argv.ts";
import { guarded, handled, type CommandResult } from "../shared/result.ts";
import { cachedOpenRefs, checkEvidence, closeOptions, retireDispatches } from "./close-host.ts";
import { holdRules, quoted } from "./hold-args.ts";
import { parseNow, pyPrintable, pyStrip } from "./item-meta.ts";
import { editPlan, locateNamed, type Edit, type Plan, type PlansEnv } from "./plan-file.ts";
import { flagText, planPathRules, withAssets } from "./plan-options.ts";
import {
  isClosed,
  itemsLayout,
  render,
  stateKind,
  Unsupported,
  type Changes,
  type Row,
} from "./table.ts";

const SPEC: Spec = {
  command: "plan",
  valued: {
    "--note": null,
    "--outcome": ["done", "dropped"],
    "--now": null,
    "--assets": null,
    "--plans-dir": null,
  },
  switches: ["--full"],
  required: [],
  lastWins: ["--note", "--outcome", "--now", "--assets", "--plans-dir", "--full"],
};
const list = (ids: readonly string[]): string =>
  ids.slice(0, 3).join(", ") + (ids.length > 3 ? ` (+${ids.length - 3} more)` : "");

const undoOf = (name: string, first: string): string =>
  `undo with orch.py plan reopen ${quoted(name)}, then orch.py item ${quoted(name)} ${quoted(first)} --state pending`;

function rowChanges(
  rows: readonly Row[],
  kindOf: (row: Row) => string | undefined,
  note: string,
  outcome: string,
  donePrefix: string,
): Map<Row, Changes> {
  const changed = new Map<Row, Changes>();
  for (const row of rows) {
    const kind = kindOf(row);
    if (kind === "done" && row.owner === "no") continue;
    const changes = new Map([
      ["owner", "no"],
      ["note", [row.note, note].filter(Boolean).join(" | ")],
    ]);
    if (kind !== "done") changes.set("state", outcome === "dropped" ? "dropped" : donePrefix);
    changed.set(row, changes);
  }
  return changed;
}

function closing(
  env: PlansEnv,
  options: ReturnType<typeof closeOptions>,
  name: string,
  note: string,
  outcome: string,
  stamp: string,
) {
  return (plan: Plan): Edit => {
    const layout = itemsLayout(plan);
    if (layout === undefined || layout.rows.some((row) => !row.wide))
      return { result: handled(1, ["action: repair the Items table before closing this plan"]) };
    const closed = isClosed(plan);
    const items = new Set(layout.rows.map((row) => row.id));
    const retired = retireDispatches(plan.path, items);
    const adviceText =
      retired.pending.length === 0
        ? []
        : [
            `advisory: plan close retired ${retired.pending.length} item(s) with pending dispatch receipts: ${list(retired.pending)}; ` +
              `if work resumes, run orch.py plan reopen ${quoted(name)}, orch.py item ${quoted(name)} ${quoted(retired.pending[0] ?? "")} --state pending, ` +
              `then orch.py item ${quoted(name)} ${quoted(retired.pending[0] ?? "")} --dispatch <new-step>`,
          ];
    if (closed)
      return {
        result: handled(0, [...adviceText, "action: none; plan closed"]),
        commit: retired.commit,
      };
    const kindOf = (row: Row): string | undefined => stateKind(row.state, options.folded);
    const open = layout.rows.filter((row) => kindOf(row) !== "done");
    const advice =
      open.length > 0 && outcome !== "dropped"
        ? [
            `advisory: plan close marked ${open.length} non-done item(s) done: ${list(open.map((row) => row.id))}; ` +
              `${undoOf(name, open[0]?.id ?? "")}, or pass --outcome dropped to drop them`,
          ]
        : [];
    const openIds = cachedOpenRefs(env, plan, layout, options);
    const openAdvice =
      openIds.length === 0
        ? []
        : [
            `advisory: plan close kept ${openIds.length} done item(s) with cached open refs: ${list(openIds)}; ` +
              undoOf(name, openIds[0] ?? ""),
          ];
    const changed = rowChanges(
      layout.rows,
      kindOf,
      note,
      outcome,
      options.prefixes.done?.[0] ?? "done",
    );
    const lines = render(plan, layout, changed, stamp, note, options);
    // Checked after cache read and render (layer-1 pre-lock), then again immediately before
    // markWrite() via beforeWrite (#3000 layer 2) with zero IO between that check and markWrite().
    const notice = checkEvidence(env, options.evidence);
    return {
      result: handled(
        0,
        [...advice, ...adviceText, ...openAdvice, "action: none; plan closed"],
        notice,
      ),
      lines,
      beforeWrite: () => void checkEvidence(env, options.evidence),
      commit: retired.commit,
    };
  };
}

/**
 * `orch.py plan close <plan> --note N [--outcome done|dropped] [--now ISO]` on an existing plan
 * file: retires every open row and unsettled dispatch receipt, reports cached open refs, checks
 * whether an `evidence_store` can act (never spawns or locks), writes the closure marker and note,
 * and records the rows that stop being blocked. Defers anything the oracle would also read or run:
 * other flags, an executable evidence store on PATH, a table that needs new columns or an unblock
 * marker rewrite, or dispatch receipts with shapes outside the plain launch/complete schema.
 */
export function runPlansClose(argv: readonly string[], inputEnv: PlansEnv): CommandResult {
  return guarded(() => {
    const [, name, ...rest] = argv;
    if (name === undefined || name.startsWith("-")) return runPlan(argv, inputEnv);
    utf8Io(inputEnv.env);
    const flags = parseFlagsWith(planPathRules(holdRules(inputEnv)), SPEC, rest);
    const env = withAssets(inputEnv, flags);
    const note = pyStrip(String(flags.get("--note") ?? ""));
    const outcome = String(flags.get("--outcome") ?? "done");
    const stamp =
      flagText(flags, "--now") === undefined
        ? new Date().toISOString().slice(0, 19) + "+00:00"
        : parseNow(flags.get("--now"), env).stamp;
    const options = closeOptions(env);
    if (note === "" || !pyPrintable(note))
      return handled(1, ["action: give --note a single-line closing reason"]);
    const path = locateNamed(env, name, true, flagText(flags, "--plans-dir"));
    if (path === undefined) return runPlan(argv, env);
    try {
      return editPlan(env, path, closing(env, options, name, note, outcome, stamp));
    } catch (error) {
      if (error instanceof Unsupported) return runPlan(argv, env);
      throw error;
    }
  });
}
