import { dirname } from "node:path";

import { runPause, runResume } from "../../commands-plans/entry.ts";
import { pyStrip } from "../../commands-plans/types.ts";
import { pyRepr } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseFlagsWith, type Rules, type Spec } from "../shared/argv.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import {
  editPlan,
  locate,
  requireSandbox,
  type Edit,
  type Plan,
  type PlansEnv,
} from "./plan-file.ts";
import { holdOf, readRecords, recordLine, scopeOf, withoutMd, type Records } from "./records.ts";

const SAFE = pythonRegex(String.raw`^[\x01-\x7f]*\Z`);
export const RULES: Rules = {
  token: (token) => {
    if (!SAFE.test(token)) deferNow("non-ASCII or NUL argument");
  },
  value: (value) => SAFE.test(value),
};
const TABLE_ROW = pythonRegex(String.raw`^[\t-\r\x1c-\x20]*\|`);
const THREAD = pythonRegex("thread", "i");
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

/** A pause lists the children and due wakeups it must cancel: only a plan with none has a fixed output. */
function requireNoChildren(plan: Plan, [start, end]: readonly [number, number]): void {
  const rows = plan.plain.slice(start, end);
  const threaded = rows.some((line) => TABLE_ROW.test(line) && THREAD.test(line));
  if (threaded || !isAbsent(withoutMd(plan.path) + ".threads.json"))
    deferNow("a pause lists child threads");
}

function decide(command: "pause" | "resume", name: string, reason: string, plan: Plan): Edit {
  const shown = pyRepr(name);
  const path = plan.path;
  const fail = (problem: string): Edit => ({
    result: handled(1, [
      `error: plan ${shown}, item None, ref None: ${problem}`,
      `action: orch.py ${command} --help`,
    ]),
  });
  if (plan.span === undefined) return fail(`plan ${shown} requires a Current state section`);
  const { index, records } = readRecords(plan);
  const previous = new Map(records);
  let lines: string[];
  if (command === "pause") {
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
 * file. Everything else defers: `--item`, `--ref`, `--plans-dir` and any other flag, a record that
 * would not parse, state the oracle also reads (assets, plans directory, ledger, thread snapshot,
 * a Threads column) and any odd file. A plan that does not exist is the refusal of `commands-plans`.
 */
export function runPlansHold(
  command: "pause" | "resume",
  argv: readonly string[],
  env: PlansEnv,
): CommandResult {
  return guarded(() => {
    const names = ["--plan", ...(command === "pause" ? ["--reason"] : [])];
    const flags = parseFlagsWith(RULES, spec(command, names), argv);
    const name = flags.get("--plan");
    const reason = flags.get("--reason");
    if (typeof name !== "string" || (command === "pause") !== (typeof reason === "string"))
      return deferNow("argparse decides");
    requireSandbox(env, false);
    const path = locate(env, name);
    if (path === undefined) return (command === "pause" ? runPause : runResume)(argv, env);
    return editPlan(env, path, (plan) => decide(command, name, String(reason ?? ""), plan));
  });
}
