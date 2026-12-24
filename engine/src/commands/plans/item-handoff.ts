import { isAbsolute, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, type CommandResult } from "../shared/result.ts";
import { handoffText, withoutPem } from "./handoff-text.ts";
import { readQueue } from "./item-ready.ts";
import { planFields } from "./plan-fields.ts";
import type { PlansEnv } from "./plan-file.ts";
import { show } from "./read-host.ts";

// `orch_item_handoff._handoff` for a plain plan without pauses or open dispatch requests.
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
const SLASHES = pythonRegex("/+$");

/** `core._safe_path`: `~`-relative under the home folder, else the last segment. */
function safePath(path: string, home: string): string {
  const base = home.replace(SLASHES, "");
  const full = isAbsolute(path) ? resolve(path) : path;
  if (full === base || full.startsWith(`${base}/`)) return `~${full.slice(base.length)}`;
  const name = full.replace(SLASHES, "").split("/").pop() ?? "";
  return name === "" ? "?" : name;
}

const capped = (items: readonly string[]): string[] =>
  items.length <= CAP
    ? [...items]
    : [...items.slice(0, CAP), `… ${items.length - CAP} more (rerun with --full)`];

/** `orch.py item handoff <plan>`. */
export function runHandoff(plan: string, rest: readonly string[], env: PlansEnv): CommandResult {
  const queue = readQueue(plan, rest, env, []);
  if ("status" in queue) return queue;
  const { path, file, rows, paused, pending } = queue;
  // The oracle records a `dispatch-reconcile` gate hold for an open request.
  if (pending.length > 0) deferNow("an open dispatch request records a gate hold");
  if (paused.size > 0) deferNow("pause records present");
  if (env.home === "") deferNow("home folder not in the environment");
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
      .map((r) => `${r.id}: ${capped(r.blockers).join(", ")}`),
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
    for (const value of capped(values.map((v) => handoffText(v)))) out.push(`${label}: ${value}`);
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
  return show(env, [...out, `action: ${next}`]);
}
