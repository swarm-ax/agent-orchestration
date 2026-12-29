import { dirname } from "node:path";

import { runPause, runResume } from "../../commands-plans/entry.ts";
import { isPrintable, pyStrip } from "../../commands-plans/types.ts";
import { pyRepr } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseFlagsWith, type Rules, type Spec } from "../shared/argv.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import { pauseHost, pauseOutput, pauseItem, type PauseInput } from "./pause-targets.ts";
import { editPlan, locateNamed, type Edit, type Plan, type PlansEnv } from "./plan-file.ts";
import { holdOf, readRecords, recordLine, scopeOf, type Records } from "./records.ts";

const SAFE = pythonRegex(String.raw`^[\x01-\x7f]*\Z`);
export const RULES: Rules = {
  token: (token) => {
    if (!SAFE.test(token)) deferNow("non-ASCII or NUL argument");
  },
  value: (value) => SAFE.test(value),
};
const SHELL_SAFE = pythonRegex(String.raw`^[A-Za-z0-9_@%+=:,./-]+\Z`);

const spec = (command: string, names: string[]): Spec => ({
  command,
  valued: Object.fromEntries(names.map((name) => [name, null])),
  switches: [],
  required: [],
  lastWins: names,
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

function pause(
  plan: Plan,
  input: PauseInput,
  item: string | undefined,
  reason: string,
  name: string,
  records: Records,
  fail: (message: string) => Edit,
): Edit {
  const key = item === undefined ? "plan" : pauseItem(plan, item, input.home);
  if (key === "ambiguous") return fail("use a unique item ID");
  if (key.startsWith("action: ")) return fail(key.slice("action: ".length));
  if (key === "missing") return fail(`unknown item ${pyRepr(item ?? "")} in plan ${name}`);
  const text = pyStrip(reason);
  if (text === "" || !isPrintable(reason))
    return fail(`invalid reason ${pyRepr(reason)}; use nonempty single-line text`);
  const lines = [`paused: ${scopeOf(plan.path, key)}`, ...pauseOutput(plan, key, input.due)];
  records.set(key, text);
  return { result: handled(0, lines) };
}

function decide(
  command: "pause" | "resume",
  name: string,
  reason: string,
  plan: Plan,
  item: string | undefined,
  input: PauseInput,
): Edit {
  const shown = pyRepr(name);
  const path = plan.path;
  const fail = (problem: string): Edit => ({
    result: handled(1, [
      `error: plan ${shown}, item ${item === undefined ? "None" : pyRepr(item)}, ref None: ${problem}`,
      `action: orch.py ${command} --help`,
    ]),
  });
  if (plan.span === undefined) {
    if (command === "resume" && item !== undefined)
      return deferNow("item resume without Current state");
    return fail(`plan ${shown} requires a Current state section`);
  }
  const { index, records } = readRecords(plan);
  const previous = new Map(records);
  let lines: string[];
  if (command === "resume" && item !== undefined) {
    const key = `item ${item}`;
    if (!records.has(key)) return deferNow("item resume needs scope lookup");
    if ([...records.keys()].some((other) => other !== key && other !== "plan"))
      return deferNow("item resume needs remaining scope lookup");
    records.delete(key);
    const remaining = records.has("plan") ? holdOf(path, "plan") : "none";
    lines = [`resumed: ${key}`, `action: ${remaining}`];
  } else if (command === "pause") {
    const edit = pause(plan, input, item, reason, shown, records, fail);
    return same(records, previous)
      ? edit
      : {
          ...edit,
          lines: withRecords(plan, plan.span[0], index, records),
        };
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
 * file. Pause also handles explicit Items tables; resume handles an exact item hold when only a
 * plan hold can remain. Ref scopes, snapshots and non-owner children defer before editing the plan.
 */
export function runPlansHold(
  command: "pause" | "resume",
  argv: readonly string[],
  env: PlansEnv,
): CommandResult {
  return guarded(() => {
    const names = ["--plan", "--item", ...(command === "pause" ? ["--reason"] : [])];
    const flags = parseFlagsWith(RULES, spec(command, names), argv);
    const name = flags.get("--plan");
    const reason = flags.get("--reason");
    const item = flags.get("--item");
    if (command === "resume" && typeof item === "string" && (!isPrintable(item) || item === ""))
      return deferNow("item resume needs a printable item ID");
    if (typeof name !== "string" || (command === "pause") !== (typeof reason === "string"))
      return deferNow("argparse decides");
    const input = pauseHost(env, command);
    const path = locateNamed(env, name);
    if (path === undefined) {
      if (typeof item === "string")
        return deferNow(
          command === "pause" ? "flag needs argparse" : "item resume of a missing plan",
        );
      return (command === "pause" ? runPause : runResume)(argv, env);
    }
    return editPlan(env, path, (plan) =>
      decide(
        command,
        name,
        String(reason ?? ""),
        plan,
        typeof item === "string" ? item : undefined,
        input,
      ),
    );
  });
}
