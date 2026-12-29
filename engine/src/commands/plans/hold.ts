import { dirname } from "node:path";

import { runPause, runResume } from "../../commands-plans/entry.ts";
import { isPrintable, pyStrip } from "../../commands-plans/types.ts";
import { pyRepr } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseFlagsWith, type Rules, type Spec } from "../shared/argv.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import {
  formatScopeList,
  pauseHost,
  pauseOutput,
  pauseItem,
  type PauseInput,
} from "./pause-targets.ts";
import { editPlan, locateNamed, type Edit, type Plan, type PlansEnv } from "./plan-file.ts";
import {
  displayKey,
  holdOf,
  matchingKeys,
  normalizedRefKey,
  readRecords,
  recordLine,
  remainingPauseHold,
  scopeOf,
  type Records,
} from "./records.ts";

const PLAN_LINE_MAX = 350;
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

function requestedKey(
  command: "pause" | "resume",
  plan: Plan,
  item: string | undefined,
  ref: string | undefined,
  name: string,
  records: Records,
  input: PauseInput,
): { key: string } | { error: string } {
  if (item !== undefined) {
    const exact = `item ${item}`;
    if (command === "resume" && records.has(exact)) return { key: exact };
    const found = pauseItem(plan, item, input.home);
    if (found === "ambiguous")
      return command === "resume" ? { key: exact } : { error: "use a unique item ID" };
    if (found.startsWith("action: "))
      return command === "resume" ? { key: exact } : { error: found.slice("action: ".length) };
    if (found === "missing")
      return command === "resume"
        ? { key: exact }
        : { error: `unknown item ${pyRepr(item)} in plan ${name}` };
    return { key: found };
  }
  if (ref !== undefined) {
    const trimmed = pyStrip(ref);
    if (trimmed === "" || !isPrintable(ref))
      return { error: `invalid ref ${pyRepr(ref)}; use a nonempty single-line ref` };
    return { key: normalizedRefKey(plan, trimmed) };
  }
  return { key: "plan" };
}

function unmatchedResume(
  name: string,
  path: string,
  item: string | undefined,
  ref: string | undefined,
  key: string,
  records: Records,
): Edit {
  const shownName = pyRepr(name);
  const targetText =
    ref !== undefined && ref !== "" ? ref : item !== undefined && item !== "" ? item : key;
  const shownTarget = pyRepr(targetText);
  const board = `orch.py board --full --plans-dir ${quoted(dirname(path))}`;
  const error = `error: ${shownName} has no unique active pause matching ${shownTarget}`;
  if (records.size === 0) return { result: handled(1, [error, `action: ${board}`]) };
  const commands = [...records.keys()].map((scope) => {
    const shownScope = displayKey(scope);
    const space = shownScope.indexOf(" ");
    const kind = space < 0 ? shownScope : shownScope.slice(0, space);
    const value = space < 0 ? "" : shownScope.slice(space + 1);
    const flag = value === "" ? [] : [quoted(`--${kind}=${value}`)];
    return ["orch.py", "resume", "--plan", quoted(name), ...flag].join(" ");
  });
  let decision = "confirm the intended scope with the owner, then run " + commands.join(" or ");
  if ("action: ".length + decision.length > PLAN_LINE_MAX) {
    const keys = formatScopeList([...records.keys()].map(displayKey));
    decision = `review the active scopes (${keys}) with ${board}`;
  }
  return { result: handled(1, [error, `action: ${decision}`]) };
}

function applyPause(
  plan: Plan,
  input: PauseInput,
  key: string,
  matches: readonly string[],
  ref: string | undefined,
  reason: string,
  records: Records,
  fail: (message: string) => Edit,
): Edit {
  const text = pyStrip(reason);
  if (text === "" || !isPrintable(reason))
    return fail(`invalid reason ${pyRepr(reason)}; use nonempty single-line text`);
  if (matches.length > 1)
    return fail(`ambiguous ref ${pyRepr(ref ?? "")}; use a repository-qualified ref`);
  const target = matches[0] ?? key;
  const lines = [`paused: ${scopeOf(plan.path, target)}`, ...pauseOutput(plan, target, input.due)];
  records.set(target, text);
  return { result: handled(0, lines) };
}

function applyResume(
  plan: Plan,
  name: string,
  item: string | undefined,
  ref: string | undefined,
  key: string,
  matches: readonly string[],
  records: Records,
): { edit: Edit; done: boolean } {
  if (matches.length !== 1)
    return { edit: unmatchedResume(name, plan.path, item, ref, key, records), done: false };
  const target = matches[0] ?? key;
  records.delete(target);
  const path = plan.path;
  let action = "none";
  if (target === "plan") {
    const left = [...records.keys()].map((scope) => holdOf(path, scope)).join("; ");
    action = left === "" ? "none" : left;
  } else {
    action = remainingPauseHold(plan, records, target);
  }
  return {
    edit: { result: handled(0, [`resumed: ${displayKey(target)}`, `action: ${action}`]) },
    done: true,
  };
}

function decide(
  command: "pause" | "resume",
  name: string,
  reason: string,
  plan: Plan,
  item: string | undefined,
  ref: string | undefined,
  input: PauseInput,
): Edit {
  const shownName = pyRepr(name);
  const fail = (problem: string): Edit => ({
    result: handled(1, [
      `error: plan ${shownName}, item ${item === undefined ? "None" : pyRepr(item)}, ref ${ref === undefined ? "None" : pyRepr(ref)}: ${problem}`,
      `action: orch.py ${command} --help`,
    ]),
  });
  if (plan.span === undefined) return fail(`plan ${shownName} requires a Current state section`);
  const { index, records } = readRecords(plan);
  const previous = new Map(records);
  const requested = requestedKey(command, plan, item, ref, shownName, records, input);
  if ("error" in requested) return fail(requested.error);
  const matches = matchingKeys(plan, requested.key, records);
  let edit: Edit;
  if (command === "pause") {
    edit = applyPause(plan, input, requested.key, matches, ref, reason, records, fail);
  } else {
    const resumed = applyResume(plan, name, item, ref, requested.key, matches, records);
    edit = resumed.edit;
    if (!resumed.done) return edit;
  }
  const edited = same(records, previous)
    ? undefined
    : withRecords(plan, plan.span[0], index, records);
  return { ...edit, ...(edited === undefined ? {} : { lines: edited }) };
}

/**
 * `orch.py pause --plan P [--item I | --ref R] --reason R` and
 * `resume --plan P [--item I | --ref R]` on an existing plan file.
 */
export function runPlansHold(
  command: "pause" | "resume",
  argv: readonly string[],
  env: PlansEnv,
): CommandResult {
  return guarded(() => {
    const names = ["--plan", "--item", "--ref", ...(command === "pause" ? ["--reason"] : [])];
    const flags = parseFlagsWith(RULES, spec(command, names), argv);
    const name = flags.get("--plan");
    const reason = flags.get("--reason");
    const item = flags.get("--item");
    const ref = flags.get("--ref");
    if (typeof item === "string" && typeof ref === "string") return deferNow("argparse decides");
    if (typeof name !== "string" || (command === "pause") !== (typeof reason === "string"))
      return deferNow("argparse decides");
    const input = pauseHost(env, command);
    const path = locateNamed(env, name);
    if (path === undefined) return (command === "pause" ? runPause : runResume)(argv, env);
    return editPlan(env, path, (plan) =>
      decide(
        command,
        name,
        String(reason ?? ""),
        plan,
        typeof item === "string" ? item : undefined,
        typeof ref === "string" ? ref : undefined,
        input,
      ),
    );
  });
}
