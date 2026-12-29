import { basename } from "node:path";

import { parseArgsWith, type Args, type ArgsSpec, type Flags } from "../shared/argv.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import { decisionGate } from "./decide-gate.ts";
import { candidates, dumpRejected, rejectedIds, reuseMatches } from "./decision-candidates.ts";
import { quoted } from "./hold.ts";
import * as meta from "./item-meta.ts";
import {
  editPlan,
  locateNamed,
  plainName,
  type Edit,
  type Plan,
  type PlansEnv,
} from "./plan-file.ts";
import { flagText, planPathRules, withAssets } from "./plan-options.ts";
import { isClosed, itemsLayout, OWNER, render, stateKind, Unsupported } from "./table.ts";

const SPEC: ArgsSpec = {
  command: "decide",
  valued: {
    "--source": null,
    "--now": null,
    "--plans-dir": null,
    "--assets": null,
    "--reuse": null,
  },
  switches: ["--full", "--reject"],
  required: [],
  lastWins: ["--source", "--now", "--plans-dir", "--full", "--reject", "--assets", "--reuse"],
  positionals: ["plan", "item", "decision"],
};

function routeLines(
  file: string,
  item: string,
  text: string,
  source: string | undefined,
  owner: string,
  full: boolean,
): string[] {
  const message = `message: Owner decision for ${file}/${item}${source === undefined ? "" : ` (received in ${source})`}: ${text}`;
  const fit = full || Array.from(message).length <= meta.PLAN_LINE_MAX;
  const detail = fit
    ? "send the message above to"
    : "rerun with --full to get the message, then send it to";
  const follow =
    source === owner ? "continue from the recorded decision" : `${detail} ${quoted(owner)}`;
  return [...(fit ? [message] : []), `action: ${follow}`];
}

function deciding(
  env: PlansEnv,
  host: meta.Host,
  item: string,
  text: string,
  source: string | undefined,
  { stamp, micro }: meta.Now,
  gate: ReturnType<typeof decisionGate>,
  flags: Flags,
) {
  const plansDir = flagText(flags, "--plans-dir");
  const reuse = flagText(flags, "--reuse");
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
    const layout = itemsLayout(plan);
    if (
      owner === undefined ||
      isClosed(plan) ||
      layout === undefined ||
      layout.rows.some((r) => !r.wide)
    )
      deferNow("missing owner, closed plan or invalid table records gate hold");
    const matches = layout.rows.filter((r) => r.id === item);
    const row = matches.length === 1 ? matches[0] : undefined;
    const match = row === undefined ? null : OWNER.exec(row.owner);
    if (row === undefined || match === null)
      deferNow("missing or invalid target records gate hold");
    const extra = meta.extraColumns(layout);
    if (!reuseMatches(env, host, plansDir, plan, layout, row, match[2], text, reuse))
      return {
        result: handled(1, [
          "action: review the current owner question; the suggested answer is no longer current",
        ]),
      };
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
        repairColumns: true,
        folded: host.folded,
        unblocks: host.unblocks,
      });
    }
    return {
      result: handled(0, routeLines(file, item, text, source, owner, flags.has("--full"))),
      lines,
      commit: gate?.(plan, owner),
    };
  };
}

function rejecting(
  env: PlansEnv,
  host: meta.Host,
  item: string,
  plansDir: string | undefined,
  now: string | undefined,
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
    if (isClosed(plan))
      return { result: handled(1, ["action: use an open plan to record the decision"]) };
    const layout = itemsLayout(plan, true);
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
    if (layout === undefined) return deferNow("missing decision layout");
    const extra = meta.extraColumns(layout);
    const rejected = rejectedIds(meta.cellOf(row, extra, "rejected_decisions"));
    if (rejected === undefined)
      return { result: handled(1, ["action: repair the item's Rejected decisions cell"]) };
    const advice = candidates(env, host, plansDir, plan, layout, row, rejected);
    const result = handled(0, ["action: continue with the open owner question"]);
    if (advice.length === 0) return { result };
    for (const entry of advice) rejected.add(entry.id);
    const changes = new Map([["rejected_decisions", dumpRejected(rejected)]]);
    return {
      result,
      lines: render(
        plan,
        layout,
        new Map([[row, changes]]),
        meta.parseNow(now, env).stamp,
        undefined,
        {
          extra,
          addColumns: ["rejected_decisions"],
          repairColumns: true,
          folded: host.folded,
          unblocks: host.unblocks,
        },
      ),
    };
  };
}

function isExplicitPathPlan(name: string): boolean {
  return name.includes("/") || name.includes("\\") || name.startsWith(".");
}

function isPathLikePlan(name: string): boolean {
  return isExplicitPathPlan(name) || name.endsWith(".md");
}

function runReject(parsed: Args, env: PlansEnv, plansDir: string | undefined): CommandResult {
  const [name, item] = parsed.positionals;
  if (name === undefined || item === undefined)
    deferNow("missing plan or item for decide --reject");
  if (!meta.ITEM_ID.test(item)) return handled(1, ["action: pass an existing item ID"]);
  if (
    parsed.flags.has("--source") ||
    parsed.positionals.length > 2 ||
    (flagText(parsed.flags, "--reuse") ?? "") !== ""
  )
    return handled(1, ["action: pass only a plan and item with decide --reject"]);
  if (!plainName(name))
    deferNow("path-like or non-plain plan argument for decide --reject needs Python");
  const host = meta.itemHost(env);
  const path = locateNamed(env, name, false, plansDir);
  if (path === undefined) {
    if (isPathLikePlan(name))
      deferNow("path-like or non-plain plan argument for decide --reject needs Python");
    return handled(1, ["action: plan not found"]);
  }
  try {
    return editPlan(
      env,
      path,
      rejecting(env, host, item, plansDir, flagText(parsed.flags, "--now")),
    );
  } catch (error) {
    if (error instanceof Unsupported) return deferNow("unsupported plan for decide --reject");
    throw error;
  }
}

export function runPlansDecide(argv: readonly string[], inputEnv: PlansEnv): CommandResult {
  return guarded(() => {
    const rules = planPathRules(meta.argumentRules(inputEnv));
    for (const token of argv) rules.token(token);
    const parsed = parseArgsWith(rules, SPEC, argv);
    const env = withAssets(inputEnv, parsed.flags);
    const plansDir = flagText(parsed.flags, "--plans-dir");
    if (parsed.flags.has("--reject")) return runReject(parsed, env, plansDir);
    const [name, item, dec] = parsed.positionals;
    if (name === undefined || item === undefined)
      return deferNow("missing plan or item for decide");
    const sourceRaw = parsed.flags.get("--source");
    const source = typeof sourceRaw === "string" ? sourceRaw : undefined;
    if (!meta.ITEM_ID.test(item)) return handled(1, ["action: pass an existing item ID"]);
    const text = meta.pyStrip(dec ?? "");
    if (
      text === "" ||
      !meta.pyPrintable(text) ||
      (source !== undefined && !meta.isThreadId(source))
    )
      return handled(1, [
        "action: pass a nonempty single-line decision and a valid source thread ID",
      ]);
    const now = meta.parseNow(parsed.flags.get("--now"), env);
    const host = meta.itemHost(env);
    const path = locateNamed(env, name, false, plansDir);
    if (path === undefined) deferNow("missing plan records a gate hold");
    try {
      const gate = decisionGate(env, host, item, parsed.flags.has("--now") ? now.local : undefined);
      const work = deciding(env, host, item, text, source, now, gate, parsed.flags);
      return editPlan(env, path, work);
    } catch (error) {
      if (error instanceof Unsupported) return deferNow("unsupported plan for decide");
      throw error;
    }
  });
}
