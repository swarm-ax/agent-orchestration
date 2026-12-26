import { requireReadablePolicy } from "../../commands-routing/assets-shape.ts";
import {
  candRef,
  dispatchRef,
  noteLines,
  pickable,
  rank,
  type Context,
  type Scan,
} from "../../commands-routing/rank.ts";
import type { YamlMap, YamlValue } from "../../core/entry.ts";
import { capacityOverlay, type Row } from "../../outcomes/entry.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { deferNow } from "../shared/result.ts";
import { manualResetAction } from "./exhaust-ledger.ts";
import { fmtOff, parseWinTime, type Now } from "./exhaust-reset.ts";
import { editFollowups } from "./followups-edit.ts";

type Flags = ReadonlyMap<string, string>;
const value = (flags: Flags, key: string): string => flags.get(key) ?? "";
export const COMPLEXITY = ["trivial", "standard", "hard", "frontier"];
export const pairsOf = (vals: Flags): string[] =>
  value(vals, "--available")
    .split(",")
    .map((pair) => pair.trim())
    .filter(Boolean);

type Redirect = { rc: number; lines: string[]; text: string };
type Selection = { vals: Flags; catalog: models.Catalog; now: Now; ledger: string; cwd: string };
type Run = { provider: string; scoped: boolean; manual: boolean };

function selectionHistory(path: string, capacity?: Row): Row[] {
  const rows: Row[] = [];
  for (const { text } of ledgerLines(path)) {
    const row = JSON.parse(text) as Row;
    if (row.event === "capacity") rows.push(row);
    else if (row.event !== "friction" && row.event !== "capacity-success")
      deferNow("selection history needs Python");
  }
  if (capacity !== undefined) rows.push(capacity);
  return rows;
}

function finish(run: Run, rc: number, lines: string[], action: string, text: string): Redirect {
  if (run.manual && rc !== 1)
    return { rc: 3, lines: [...lines, manualResetAction(run.provider, run.scoped, action)], text };
  return { rc, lines: [...lines, `action: ${action}`], text };
}

function resume(text: string, now: Now, ref: string, needs: string, after: string) {
  const entry: YamlMap = new Map<string, YamlValue>([
    ["kind", "resume"],
    ["ref", ref],
    ["needs", needs],
    ["after", after],
    ["on_recovery", true],
    ["recorded_at", now.ts],
  ]);
  const label = `[resume] ${ref} (needs ${needs}, after ${after})`;
  const state = { replay: false };
  const edited = editFollowups(text, now.ts, (_, rows) => {
    const old = rows[0];
    if (rows.length === 0) rows.push(entry);
    else if (
      rows.length === 1 &&
      old instanceof Map &&
      old.size === entry.size &&
      [...entry].every(([key, item]) =>
        key === "recorded_at" ? typeof old.get(key) === "string" : old.get(key) === item,
      )
    )
      state.replay = true;
    else deferNow("existing follow-ups need Python");
  });
  if (edited.status !== "ok") deferNow("resume follow-up needs Python");
  const line = state.replay ? "followup already scheduled" : "followup recorded";
  return {
    text: edited.text,
    line: `${line}: ${label}`,
    recorded: state.replay ? "in place" : "recorded",
  };
}

function hold(
  input: Selection,
  run: Run,
  context: Context,
  pairs: string[],
  tier: string,
  notes: string[],
  text: string,
): Redirect {
  if (context.author || run.manual || text === "") deferNow("selection hold needs Python");
  if (pairs.length !== 1) deferNow("competing resets need Python");
  const [provider = ""] = (pairs[0] ?? "").split(":", 1);
  const state = models.providerState(context.assets, provider, context.now);
  const until = parseWinTime(state.pool.get("exhausted_until"), input.now);
  if (
    state.status !== "exhausted" ||
    until === undefined ||
    state.pool.has("groups") ||
    state.pool.has("windows")
  )
    deferNow("scoped or unknown reset needs Python");
  const open = new Map(context.assets);
  const pool = new Map(state.pool).set("status", "ok");
  open.set("providers", [pool]);
  const candidate = pickable(rank({ ...context, assets: open }, pairs));
  const { vals, now } = input;
  const after = fmtOff(until.ms + 120_000, now.off);
  const needs = context.ladderCap !== undefined ? `provider:${provider}/${candidate.id}` : tier;
  const ref = value(vals, "--ref") || "current-task";
  const followup = resume(text, now, ref, needs, after);
  notes.push(followup.line);
  const schedule = value(vals, "--schedule");
  const action = vals.has("--self")
    ? `hold until ${after}; schedule this conversation's resume` +
      (schedule
        ? `, then pause supervision schedule ${schedule} (enabled: false) once it is scheduled, and re-enable ${schedule} on resume`
        : " and pause any supervision schedule until then")
    : `hold until ${after}; follow-up ${followup.recorded}: schedule its wakeup`;
  return finish(run, 4, notes, action, followup.text);
}

function ladder(scan: Scan, tier: string, floor: number, coordination: string, self: boolean) {
  const pick = pickable(scan);
  if (scan.rows.some((row) => row.provider !== pick.provider))
    deferNow("cross-provider ladder needs Python");
  let top = pick.rated.find(([effort]) => effort === pick.effort)?.[1] ?? 0;
  const same = [candRef(pick)];
  for (const row of scan.rows)
    for (const [effort, score] of row.rated)
      if (score > top && same.length < 3) {
        top = score;
        same.push(candRef(row, effort));
      }
  const lines = noteLines(scan.notes);
  lines.unshift(
    `orchestrator tier ${tier} (>= ${floor}; coordination ${coordination})`,
    `ladder: ${same.join(" -> ")}`,
  );
  const action = self
    ? `switch this conversation to ${candRef(pick)} in place, or hand off with orch.py launch <spec> (references/orchestrator.md "Orchestrator's own quota")`
    : `launch the orchestrator on ${dispatchRef(pick)}; climb the ladder only on an escalation trigger (references/escalation.md)`;
  return { lines, action: action + "; log it with --role orchestrator --rubric <rubric>" };
}

function selectionContext(input: Selection, assets: YamlMap, capacity?: Row) {
  const { vals, catalog, now, ledger } = input;
  const orchestrator = vals.has("--self") || vals.get("--role") === "orchestrator";
  const impl = value(vals, "--implementer");
  const author = impl ? models.resolveImplementer(catalog, impl) : undefined;
  if (impl && !author) deferNow("unknown implementing model");
  const high = value(vals, "--risk") === "high" ? 1 : 0;
  const tier = `T${orchestrator ? Number(vals.get("--coordination")) + 1 : Math.min(4, COMPLEXITY.indexOf(value(vals, "--complexity")) + 1 + high * (author ? 2 : 1))}`;
  const floors = models.tierFloors(assets);
  const floor = Number(floors.get(tier));
  const resolve = models.resolver(catalog);
  const clock = { ms: now.ms, offsetMinutes: now.off };
  const cooled = capacityOverlay(assets, selectionHistory(ledger, capacity), resolve, clock);
  const context: Context = {
    assets: cooled,
    floor,
    now: clock,
    resolve,
    author,
    emergency: models.emergencyEfforts(catalog),
    avoid: models.avoidMatch(cooled, resolve),
    paced: floor >= Number(floors.get("T3")),
    ...(orchestrator ? { ladderCap: "high" } : {}),
  };
  return { context, tier };
}

export function redirect(
  input: Selection,
  run: Run,
  assets: YamlMap,
  text: string,
  capacity?: Row,
): Redirect {
  const { vals } = input;
  if (vals.has("--full") || vals.has("--ui")) deferNow("selection output needs Python");
  requireReadablePolicy(input.cwd);
  const prefs = assets.get("preferences");
  const supported =
    "tier_floors models capacity quota_reset_timezone relative_reset_lag_minutes below_tier".split(
      " ",
    );
  if (prefs instanceof Map && [...prefs.keys()].some((key) => !supported.includes(key)))
    deferNow("selection preferences need Python");
  const { context, tier } = selectionContext(input, assets, capacity);
  const pairs = pairsOf(vals);
  const scan = rank(context, pairs);
  const notes = noteLines(scan.notes);
  if (scan.rows.length === 0) {
    if (
      scan.notes.some(
        ([, reason]) => reason.includes("exhausted") || reason.startsWith("capacity backoff"),
      )
    )
      return hold(input, run, context, pairs, tier, notes, text);
    if (context.author || scan.notes.some(([, reason]) => reason.endsWith(", skipped")))
      deferNow("selection fallback needs Python");
    const research = notes.some((line) => line.includes("research-unrated.md"));
    return finish(
      run,
      2,
      notes,
      "no tier match: " +
        (research ? "run references/research-unrated.md or ask the user" : "ask the user"),
      text,
    );
  }
  if (context.paced) deferNow("selection pacing needs Python");
  if (context.ladderCap !== undefined) {
    const selected = ladder(
      scan,
      tier,
      context.floor,
      vals.get("--coordination") ?? "",
      vals.has("--self") && !run.manual,
    );
    return finish(run, 0, selected.lines, selected.action, text);
  }
  if (!context.author && context.assets.get("followups") !== undefined)
    deferNow("due follow-ups need Python");
  const pick = dispatchRef(pickable(scan));
  const action = context.author
    ? `dispatch reviewer ${pick} now`
    : `dispatch ${pick} now; choose the reviewer when its step starts`;
  return finish(run, 0, context.author ? [] : notes, action, text);
}

export function capacityRedirect(
  input: Omit<Selection, "ledger">,
  provider: string,
  assets: YamlMap,
): (ledger: string, row?: Row) => Redirect {
  return (ledger, row) =>
    redirect({ ...input, ledger }, { provider, scoped: true, manual: false }, assets, "", row);
}
