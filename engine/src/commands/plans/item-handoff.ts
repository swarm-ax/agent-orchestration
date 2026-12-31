import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, type CommandResult } from "../shared/result.ts";
import { holdPendingRequest } from "./handoff-hold.ts";
import { handoffText, withoutPem } from "./handoff-text.ts";
import { findMatch, missingItem, safePath } from "./item-meta.ts";
import { readQueue } from "./item-ready.ts";
import { planFields } from "./plan-fields.ts";
import type { PlansEnv } from "./plan-file.ts";
import { show } from "./read-host.ts";
import { holdOf } from "./records.ts";

const CAP = 10;
const FIELDS = new Map([
  ["verified head", "head"],
  ["last verified head", "head"],
  ["last verified commit", "head"],
  ["phase", "phase"],
  ["checks", "checks"],
  ["remaining checks", "checks"],
  ["blockers", "blockers"],
  ["approvals", "approvals"],
  ["approved checkpoints", "approvals"],
  ["owner decisions", "decisions"],
  ["artifacts", "artifacts"],
  ["skills", "skills"],
  ["phase skills", "skills"],
]);
const COMMIT = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);
const TICKS = pythonRegex("^`+|`+$", "g");

const capped = (items: readonly string[], full: boolean): string[] =>
  full || items.length <= CAP
    ? [...items]
    : [...items.slice(0, CAP), `… ${items.length - CAP} more (rerun with --full)`];

type Queue = Exclude<ReturnType<typeof readQueue>, CommandResult>;

function selectRows(
  queue: Queue,
  selector: string | undefined,
  env: PlansEnv,
): Queue["rows"] | CommandResult {
  if (selector === undefined) return queue.rows;
  const match =
    queue.layout === undefined ? "missing" : findMatch(queue.layout, selector, undefined);
  if (match === "ambiguous") return show(env, ["action: use a unique item ID"], 1);
  if (match === "missing")
    return show(
      env,
      [missingItem(selector, queue.path, env.home, "action: give --only an existing item ID")],
      1,
    );
  // The same layout produced the queue, and findMatch requires the ID to be unique.
  return queue.rows.filter((row) => row.id === match.row.id);
}

/** `orch.py item handoff <plan>`. */
export function runHandoff(plan: string, rest: readonly string[], env: PlansEnv): CommandResult {
  const queue = readQueue(plan, rest, env, ["--full"], { "--only": null });
  if ("status" in queue) return queue;
  const { path, file, paused, pending, heldIds, flags } = queue;
  const only = flags.get("--only");
  const selector = typeof only === "string" ? only : undefined;
  const firstPending = pending.find(
    (request) => selector === undefined || request.item === selector,
  );
  if (firstPending !== undefined) return holdPendingRequest(env, file, firstPending);
  const selected = selectRows(queue, selector, env);
  if (!Array.isArray(selected)) return selected;
  const scopes =
    selector !== undefined && selector !== ""
      ? selected.flatMap((row) => {
          const scope = heldIds.get(row.id);
          return scope === undefined ? [] : [scope];
        })
      : paused.has("plan")
        ? ["plan"]
        : [...paused.keys()];
  const holds = [...new Set(scopes.map((key) => holdOf(path, key)))];
  const rows = selected.filter((row) => !heldIds.has(row.id));
  if (holds.length > 0 && rows.length === 0) return show(env, [`action: ${holds.join("; ")}`]);
  if (env.home === "") deferNow("home folder not in the environment");
  return renderHandoff(queue, env, rows, holds, flags.has("--full"));
}

function renderHandoff(
  { path, file }: Queue,
  env: PlansEnv,
  rows: Queue["rows"],
  holds: string[],
  full: boolean,
): CommandResult {
  const [from, to] = file.span ?? [0, 0];
  const fields = planFields(withoutPem(file.plain.slice(from, to).join("\n")).split("\n"), FIELDS);
  const get = (key: string): string[] => fields.get(key) ?? [];
  const head =
    [...get("head")]
      .reverse()
      .map((v) => v.replace(TICKS, ""))
      .find((v) => COMMIT.test(v)) ?? "unrecorded";
  const ready = rows.filter((row) => row.readiness === "ready");
  const active = rows.filter((row) => row.readiness === "active");
  const decisions = [
    ...get("decisions"),
    ...rows
      .filter((r) => r.asks)
      .map((r) => (r.decision === "" ? `owner decision for ${r.id}` : r.decision)),
  ];
  const blocked = [
    ...get("blockers"),
    ...rows
      .filter((r) => r.readiness === "blocked")
      .map((r) => `${r.id}: ${capped(r.blockers, full).join(", ")}`),
  ];
  const sections: ReadonlyArray<readonly [string, readonly string[]]> = [
    ["phase", get("phase")],
    ["ready", ready.map((r) => `${r.id} ${r.title}`)],
    ["active", active.map((r) => `${r.id} ${r.title}`)],
    ["blocked", blocked],
    ["owner decision", decisions],
    ["approval", get("approvals")],
    ["remaining check", get("checks")],
    ["artifact", get("artifacts")],
    ["skill", get("skills")],
  ];
  const out = [`handoff: ${handoffText(safePath(path, env.home))}; verified head: ${head}`];
  for (const [label, values] of sections)
    for (const value of capped(
      values.map((v) => handoffText(v)),
      full,
    ))
      out.push(`${label}: ${value}`);
  const first = ready[0] ?? active[0];
  const next =
    first !== undefined
      ? `${ready.length > 0 ? "take" : "resume"} ${handoffText(`${first.id} ${first.title}`)} through the existing gates`
      : decisions.length > 0
        ? "bring the listed decisions to the owner"
        : get("checks").length > 0
          ? "run the first remaining check"
          : blocked.length > 0
            ? "resolve the first blocker"
            : "no remaining work recorded";
  return show(env, [...out, `action: ${[...holds, next].join("; ")}`]);
}
