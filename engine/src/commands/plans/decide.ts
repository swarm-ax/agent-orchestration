import { basename } from "node:path";

import { runDecide } from "../../commands-plans/entry.ts";
import { parseArgsWith, type Args, type ArgsSpec, type Rules } from "../shared/argv.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import { decisionGate, plansHaveDecisions } from "./decide-gate.ts";
import { locateDecidePlan } from "./decide-path.ts";
import { quoted } from "./hold.ts";
import * as meta from "./item-meta.ts";
import { editPlan, plainName, type Edit, type Plan, type PlansEnv } from "./plan-file.ts";
import { isClosed, itemsLayout, OWNER, render, stateKind, Unsupported } from "./table.ts";

const SPEC: ArgsSpec = {
  command: "decide",
  valued: { "--source": null, "--now": null, "--plans-dir": null },
  switches: ["--full", "--reject"],
  required: [],
  lastWins: ["--source", "--now", "--plans-dir", "--full", "--reject"],
  positionals: ["plan", "item", "decision"],
};

const decideRules = (rules: Rules): Rules => ({
  token: rules.token,
  value: (value, name) =>
    name === "--plans-dir" ? value.trim() !== "" && plainName(value) : rules.value(value, name),
});

function routeLines(
  file: string,
  item: string,
  text: string,
  source: string | undefined,
  owner: string,
  full: boolean,
): string[] {
  const message = `message: Owner decision for ${file}/${item}${source === undefined ? "" : ` (received in ${source})`}: ${text}`;
  const fit = full || message.length <= meta.PLAN_LINE_MAX;
  const detail = fit
    ? "send the message above to"
    : "rerun with --full to get the message, then send it to";
  const follow =
    source === owner ? "continue from the recorded decision" : `${detail} ${quoted(owner)}`;
  return [...(fit ? [message] : []), `action: ${follow}`];
}

function deciding(
  host: meta.Host,
  item: string,
  text: string,
  source: string | undefined,
  stamp: string,
  micro: string,
  full: boolean,
  gate: ReturnType<typeof decisionGate>,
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
    return {
      result: handled(0, routeLines(file, item, text, source, owner, full)),
      lines,
      commit: gate?.(plan, owner),
    };
  };
}

function hasDecisions(plan: Pick<Plan, "lines" | "plain" | "span">): boolean {
  const layout = itemsLayout(plan);
  if (layout === undefined) return false;
  if (layout.rows.some((r) => !r.wide)) deferNow("malformed Items table in plan scan");
  const extra = meta.extraColumns(layout);
  return layout.rows.some((r) => meta.cellOf(r, extra, "decisions") !== "");
}

function isValidRejectedDecisions(raw: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    deferNow("malformed JSON in Rejected decisions cell needs Python");
  }
  return Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string");
}

function rejecting(env: PlansEnv, host: meta.Host, item: string, plansDir: string | undefined) {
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
    if (isClosed(plan))
      return { result: handled(1, ["action: use an open plan to record the decision"]) };
    const layout = itemsLayout(plan);
    if (layout !== undefined && !layout.columns.has("id"))
      deferNow("legacy Items table without ID column needs Python");
    const found = layout === undefined ? "missing" : meta.findMatch(layout, item, undefined);
    if (found === "ambiguous") return { result: handled(1, ["action: use a unique item ID"]) };
    if (found === "missing")
      return { result: handled(1, [meta.missingItem(item, plan.path, env.home)]) };
    const row = found.row;
    const match = row.id === item && row.wide ? OWNER.exec(row.owner) : null;
    if (match === null)
      return {
        result: handled(1, [
          "action: use the ID of an existing item with a valid Needs owner cell",
        ]),
      };
    if (match[2] === undefined && stateKind(row.state, host.folded) !== "needs-owner")
      return {
        result: handled(1, ["action: reject advice on an item with an open owner question"]),
      };
    const rejected =
      layout === undefined ? "" : meta.cellOf(row, meta.extraColumns(layout), "rejected_decisions");
    if (rejected !== "" && !isValidRejectedDecisions(rejected))
      return { result: handled(1, ["action: repair the item's Rejected decisions cell"]) };
    if (plansHaveDecisions(env, plan, hasDecisions, plansDir))
      deferNow("decision candidates need Python");
    return { result: handled(0, ["action: continue with the open owner question"]) };
  };
}

function isExplicitPathPlan(name: string): boolean {
  return name.includes("/") || name.includes("\\") || name.startsWith(".");
}

function isPathLikePlan(name: string): boolean {
  return isExplicitPathPlan(name) || name.endsWith(".md");
}

function runReject(parsed: Args, env: PlansEnv, plansDir: string | undefined): CommandResult {
  if (parsed.flags.has("--source")) deferNow("flag with decide --reject needs Python");
  if (parsed.positionals.length > 2)
    deferNow("extra positional arguments for decide --reject need Python");
  const [name, item] = parsed.positionals;
  if (name === undefined || item === undefined)
    deferNow("missing plan or item for decide --reject");
  if (!meta.ITEM_ID.test(item)) return handled(1, ["action: pass an existing item ID"]);
  if (!plainName(name) || isExplicitPathPlan(name))
    deferNow("path-like or non-plain plan argument for decide --reject needs Python");
  const host = meta.itemHost(env);
  const path = locateDecidePlan(env, name, plansDir);
  if (path === undefined) {
    if (isPathLikePlan(name))
      deferNow("path-like or non-plain plan argument for decide --reject needs Python");
    return handled(1, ["action: plan not found"]);
  }
  try {
    return editPlan(env, path, rejecting(env, host, item, plansDir));
  } catch (error) {
    if (error instanceof Unsupported) return deferNow("unsupported plan for decide --reject");
    throw error;
  }
}

/**
 * `orch.py decide <plan> <id> <decision> [--source THREAD] [--now ISO] [--full] [--plans-dir DIR]`
 * on an existing open plan with an `Owner thread:`, plus `decide --reject <plan> <id>` (with
 * optional `--full`, `--plans-dir`, `--now`) when no candidate decisions exist.
 * Defers `--reuse`, `--repo`/`--repo-dir`, `--assets`, missing/invalid targets, closed plans,
 * missing owner threads (all of which record gate holds), and malformed `Decisions` cells.
 */
export function runPlansDecide(argv: readonly string[], env: PlansEnv): CommandResult {
  return guarded(() => {
    const rules = decideRules(meta.argumentRules(env));
    for (const token of argv) rules.token(token);
    const parsed = parseArgsWith(rules, SPEC, argv);
    const plansDirRaw = parsed.flags.get("--plans-dir");
    const plansDir = typeof plansDirRaw === "string" ? plansDirRaw : undefined;
    if (parsed.flags.has("--reject")) return runReject(parsed, env, plansDir);
    const [name, item, dec] = parsed.positionals;
    if (name === undefined || item === undefined || dec === undefined) return runDecide(argv, env);
    const sourceRaw = parsed.flags.get("--source");
    const source = typeof sourceRaw === "string" ? sourceRaw : undefined;
    const { stamp, micro, local } = meta.parseNow(parsed.flags.get("--now"), env);
    const host = meta.itemHost(env);
    const path = locateDecidePlan(env, name, plansDir);
    if (path === undefined) {
      if (host.gateLedger !== undefined) deferNow("missing plan records a gate hold");
      return runDecide(argv, env);
    }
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
      const gate = decisionGate(env, host, item, parsed.flags.has("--now") ? local : undefined);
      return editPlan(
        env,
        path,
        deciding(host, item, text, source, stamp, micro, parsed.flags.has("--full"), gate),
      );
    } catch (error) {
      if (error instanceof Unsupported) return runDecide(argv, env);
      throw error;
    }
  });
}
