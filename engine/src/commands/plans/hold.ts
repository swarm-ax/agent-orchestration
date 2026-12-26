import { dirname } from "node:path";

import { runPause, runResume } from "../../commands-plans/entry.ts";
import { pyStrip } from "../../commands-plans/types.ts";
import { pyRepr } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseFlagsWith, type Rules, type Spec } from "../shared/argv.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import { editPlan, locateNamed, type Edit, type Plan, type PlansEnv } from "./plan-file.ts";
import { holdHost } from "./read-host.ts";
import {
  holdOf,
  readRecords,
  recordLine,
  requireNoChildren,
  scopeOf,
  type Records,
} from "./records.ts";

const SAFE = pythonRegex(String.raw`^[\x01-\x7f]*\Z`);
export const RULES: Rules = {
  token: (token) => {
    if (!SAFE.test(token)) deferNow("non-ASCII or NUL argument");
  },
  value: (value) => SAFE.test(value),
};
const SHELL_SAFE = pythonRegex(String.raw`^[A-Za-z0-9_@%+=:,./-]+\Z`);
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);

const spec = (command: string, names: string[]): Spec => ({
  command,
  valued: Object.fromEntries(names.map((name) => [name, null])),
  switches: [],
  required: [],
});

/** `shlex.quote`, for the `--plans-dir` value the oracle echoes. */
export const quoted = (text: string): string =>
  SHELL_SAFE.test(text) ? text : `'${text.replaceAll("'", `'"'"'`)}'`;

const same = (left: Records, right: Records): boolean =>
  left.size === right.size && [...left].every(([key, value]) => right.get(key) === value);

/** The plan's lines after `pause_cmd` swaps in the pause record (or drops it when none is left). */
function withRecords(plan: Plan, start: number, index: number | undefined, records: Records) {
  const lines = [...plan.lines];
  const eol = (lines[start] ?? "").endsWith("\r\n") ? "\r\n" : "\n";
  const at = index ?? start + 1;
  const before = lines[at - 1] ?? "";
  if (before !== "" && !before.endsWith("\n") && !before.endsWith("\r"))
    lines[at - 1] = before + eol;
  const record = records.size > 0 ? [recordLine(records, eol)] : [];
  lines.splice(at, index === undefined ? 0 : 1, ...record);
  return lines;
}

function decide(
  command: "pause" | "resume",
  name: string,
  reason: string,
  plan: Plan,
  item?: string,
): Edit {
  const shown = pyRepr(name);
  const path = plan.path;
  const fail = (problem: string): Edit => ({
    result: handled(1, [
      `error: plan ${shown}, item None, ref None: ${problem}`,
      `action: orch.py ${command} --help`,
    ]),
  });
  if (plan.span === undefined) {
    if (item !== undefined) return deferNow("item resume without Current state");
    return fail(`plan ${shown} requires a Current state section`);
  }
  const { index, records } = readRecords(plan);
  const previous = new Map(records);
  let lines: string[];
  if (item !== undefined) {
    const key = `item ${item}`;
    if (!records.has(key)) return deferNow("item resume needs scope lookup");
    if ([...records.keys()].some((other) => other !== key && other !== "plan"))
      return deferNow("item resume needs remaining scope lookup");
    records.delete(key);
    const remaining = records.has("plan") ? holdOf(path, "plan") : "none";
    lines = [`resumed: ${key}`, `action: ${remaining}`];
  } else if (command === "pause") {
    const text = pyStrip(reason);
    if (text === "" || !PRINTABLE.test(reason))
      return fail(`invalid reason ${pyRepr(reason)}; use nonempty single-line text`);
    requireNoChildren(plan, plan.span);
    records.set("plan", text);
    lines = [`paused: ${scopeOf(path, "plan")}`, `action: ${holdOf(path, "plan")}`];
  } else if (records.delete("plan")) {
    const left = [...records.keys()].map((key) => holdOf(path, key)).join("; ");
    lines = ["resumed: plan", `action: ${left === "" ? "none" : left}`];
  } else if (records.size > 0) {
    return deferNow("resume of another scope names the active pauses");
  } else {
    return {
      result: handled(1, [
        `error: ${shown} has no unique active pause matching 'plan'`,
        `action: orch.py board --full --plans-dir ${quoted(dirname(path))}`,
      ]),
    };
  }
  const edited = same(records, previous)
    ? undefined
    : withRecords(plan, plan.span[0], index, records);
  return { result: handled(0, lines), lines: edited };
}

/**
 * `orch.py pause --plan P --reason R` and `resume --plan P` (whole-plan hold) on an existing plan
 * file. Resume also handles an exact item hold when only a plan hold can remain. Other forms defer:
 * `--ref`, `--plans-dir` and any other flag, a record that
 * would not parse, state the oracle also reads (assets, plans directory, ledger, thread snapshot,
 * a Threads column) and any odd file. A plan that does not exist is the refusal of `commands-plans`.
 */
export function runPlansHold(
  command: "pause" | "resume",
  argv: readonly string[],
  env: PlansEnv,
): CommandResult {
  return guarded(() => {
    const names = ["--plan", ...(command === "pause" ? ["--reason"] : ["--item"])];
    const flags = parseFlagsWith(RULES, spec(command, names), argv);
    const name = flags.get("--plan");
    const reason = flags.get("--reason");
    const item = flags.get("--item");
    if (typeof item === "string" && (!PRINTABLE.test(item) || item === ""))
      return deferNow("item resume needs a printable item ID");
    if (typeof name !== "string" || (command === "pause") !== (typeof reason === "string"))
      return deferNow("argparse decides");
    const { followups } = holdHost(env, false);
    // A pause also lists the due followups of the assets, from the catalog and the clock.
    if (command === "pause" && followups) deferNow("a pause lists due followups");
    const path = locateNamed(env, name);
    if (path === undefined) {
      if (typeof item === "string") return deferNow("item resume of a missing plan");
      return (command === "pause" ? runPause : runResume)(argv, env);
    }
    return editPlan(env, path, (plan) =>
      decide(
        command,
        name,
        String(reason ?? ""),
        plan,
        typeof item === "string" ? item : undefined,
      ),
    );
  });
}
