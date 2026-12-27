import { basename } from "node:path";

import { runDecide } from "../../commands-plans/entry.ts";
import { parseFlagsWith, type Spec } from "../shared/argv.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import { decisionGate } from "./decide-gate.ts";
import { quoted } from "./hold.ts";
import * as meta from "./item-meta.ts";
import { editPlan, locateNamed, type Edit, type Plan, type PlansEnv } from "./plan-file.ts";
import { itemHost, type Host } from "./read-host.ts";
import { isClosed, itemsLayout, OWNER, render, stateKind, Unsupported } from "./table.ts";

const SPEC: Spec = {
  command: "decide",
  valued: { "--source": null, "--now": null },
  switches: [],
  required: [],
};

function routeLines(
  file: string,
  item: string,
  text: string,
  source: string | undefined,
  owner: string,
): string[] {
  const message = `message: Owner decision for ${file}/${item}${source === undefined ? "" : ` (received in ${source})`}: ${text}`;
  const fit = message.length <= meta.PLAN_LINE_MAX;
  const detail = fit
    ? "send the message above to"
    : "rerun with --full to get the message, then send it to";
  const follow =
    source === owner ? "continue from the recorded decision" : `${detail} ${quoted(owner)}`;
  return [...(fit ? [message] : []), `action: ${follow}`];
}

function deciding(
  host: Host,
  item: string,
  text: string,
  source: string | undefined,
  stamp: string,
  micro: string,
  prepare: (plan: Plan, owner: string) => void,
) {
  return (plan: Plan): Edit => {
    const file = basename(plan.path);
    if (plan.span === undefined) {
      const name = meta.shown(file);
      return {
        result: handled(1, [
          `error: plan ${name} has no Current state section`,
          `action: add a ## Current state section with the Items table to ${name} and rerun decide`,
        ]),
      };
    }
    const owner = meta.findPlanOwner(plan);
    const layout = owner === undefined || isClosed(plan) ? undefined : itemsLayout(plan);
    if (owner === undefined || layout === undefined || layout.rows.some((r) => !r.wide))
      deferNow("missing owner, closed plan or invalid table records gate hold");
    const matches = layout.rows.filter((r) => r.id === item);
    const row = matches.length === 1 ? matches[0] : undefined;
    const match = row === undefined ? null : OWNER.exec(row.owner);
    if (row === undefined || match === null)
      deferNow("missing or invalid target records gate hold");
    const extra = meta.extraColumns(layout);
    const decisions = meta.parseDecisions(meta.cellOf(row, extra, "decisions"));
    const latest = decisions[decisions.length - 1];
    const [question, sourceVal] = [match[2], source ?? null];
    let lines: readonly string[] | undefined;
    if (question !== undefined || latest?.text !== text || latest.source !== sourceVal) {
      const entry: meta.DecisionEntry = { at: micro, text, source: sourceVal, question };
      const changes = new Map([
        ["owner", "no"],
        ["decisions", meta.dumpDecisions([...decisions, entry])],
      ]);
      if (stateKind(row.state, host.folded) === "needs-owner")
        changes.set("state", host.prefixes.blocked?.[0] ?? "blocked");
      lines = render(plan, layout, new Map([[row, changes]]), stamp, undefined, {
        extra,
        addColumns: ["decisions"],
        folded: host.folded,
        unblocks: host.unblocks,
      });
    }
    prepare(plan, owner);
    return { result: handled(0, routeLines(file, item, text, source, owner)), lines };
  };
}

/**
 * `orch.py decide <plan> <id> <decision> [--source THREAD] [--now ISO]` on an existing open plan
 * with an `Owner thread:`. Defers `--reject`, `--reuse`, missing/invalid targets, closed plans,
 * missing owner threads (all of which record gate holds), and malformed `Decisions` cells.
 */
export function runPlansDecide(argv: readonly string[], env: PlansEnv): CommandResult {
  return guarded(() => {
    const rules = meta.argumentRules(env);
    for (const token of argv) rules.token(token);
    const [name, item, dec, ...rest] = argv;
    if (
      name === undefined ||
      item === undefined ||
      dec === undefined ||
      [name, item, dec].some((s) => s.startsWith("-"))
    )
      return runDecide(argv, env);
    const flags = parseFlagsWith(rules, SPEC, rest);
    const sourceRaw = flags.get("--source");
    const source = typeof sourceRaw === "string" ? sourceRaw : undefined;
    const { stamp, micro, local } = meta.parseNow(flags.get("--now"), env);
    const host = itemHost(env);
    const path = locateNamed(env, name);
    if (path === undefined) return runDecide(argv, env);
    if (!meta.ITEM_ID.test(item)) return handled(1, ["action: pass an existing item ID"]);
    const text = meta.pyStrip(dec);
    if (
      text === "" ||
      !meta.pyPrintable(text) ||
      (source !== undefined && !meta.isThreadId(source))
    )
      return handled(1, [
        "action: pass a nonempty single-line decision and a valid source thread ID",
      ]);
    try {
      const gate = decisionGate(env, item, local, host.defaultRepo);
      const result = editPlan(
        env,
        path,
        deciding(host, item, text, source, stamp, micro, gate.prepare),
      );
      if (result.status === "handled" && result.exitCode === 0) {
        const notes = gate.record();
        if (notes.length > 0) return { ...result, stdout: notes.join("\n") + "\n" + result.stdout };
      }
      return result;
    } catch (error) {
      if (error instanceof Unsupported) return runDecide(argv, env);
      throw error;
    }
  });
}
