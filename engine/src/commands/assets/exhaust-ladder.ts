import { buildLadder } from "../../commands-routing/ladder.ts";
import { candRef, pickable, rank, type Context, type Scan } from "../../commands-routing/rank.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { deferNow } from "../shared/result.ts";
import { recordResume, type Resume } from "./exhaust-reselect.ts";
import { fmtOff, parseWinTime } from "./exhaust-reset.ts";
import type { Selection } from "./exhaust-selection-context.ts";

const value = (flags: Selection["vals"], key: string): string => flags.get(key) ?? "";

export function exhaustLadder(
  scan: Scan,
  floor: number,
  coordination: string,
  self: boolean,
  cwd: string,
  assetsPath: string,
): { lines: string[]; action: string } {
  const { lines, act, rungs } = buildLadder(coordination, floor, scan, {
    cwd,
    assetsPath,
    repoRoot: "",
    env: {},
  });
  if (!self) return { lines, action: act };
  const start = pickable(scan);
  const alternate = rungs.find(({ row }) => row.provider !== start.provider);
  const approve = alternate
    ? `; ask the user before the phase-boundary provider switch to ${candRef(alternate.row, alternate.effort)}`
    : "";
  return {
    lines,
    action:
      `switch this conversation to ${candRef(start)} in place, or hand off with orch.py launch <spec> (references/orchestrator.md "Orchestrator's own quota")` +
      approve +
      "; log it with --role orchestrator --rubric <rubric>",
  };
}

export function orchestratorHold(
  input: Selection,
  context: Context,
  pairs: string[],
  text: string,
  aliased: boolean,
): { action: string; followup: Resume } {
  if (aliased) deferNow("alias hold needs Python");
  if (pairs.length !== 1) deferNow("competing resets need Python");
  const [provider = ""] = (pairs[0] ?? "").split(":", 1);
  const state = models.providerState(context.assets, provider, context.now);
  const until = parseWinTime(state.pool.get("exhausted_until"), input.now);
  if (
    state.status !== "exhausted" ||
    until === undefined ||
    state.pool.has("groups") ||
    state.pool.has("windows") ||
    state.pool.get("id") !== provider
  )
    deferNow("scoped or unknown reset needs Python");
  const open = new Map(context.assets);
  open.set("providers", [new Map(state.pool).set("status", "ok")]);
  const candidate = pickable(rank({ ...context, assets: open }, pairs));
  const { vals, now } = input;
  const after = fmtOff(until.ms + 120_000, until.off);
  const needs = `provider:${provider}/${candidate.id}`;
  const followup = recordResume(text, now, value(vals, "--ref") || "current-task", needs, after);
  const schedule = value(vals, "--schedule");
  const action = vals.has("--self")
    ? `hold until ${after}; schedule this conversation's resume` +
      (schedule
        ? `, then pause supervision schedule ${schedule} (enabled: false) once it is scheduled, and re-enable ${schedule} on resume`
        : " and pause any supervision schedule until then")
    : `hold until ${after}; follow-up ${followup.recorded}: schedule its wakeup`;
  return { action, followup };
}
