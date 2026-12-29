import { dirname } from "node:path";

import { pyStrip } from "../../commands-plans/types.ts";
import { pyRepr } from "../../core/entry.ts";
import { pyPrintable } from "../../host/text.ts";
import { guarded, handled, type CommandResult } from "../shared/result.ts";
import { holdArgs, quoted } from "./hold-args.ts";
import {
  formatScopeList,
  pauseHost,
  pauseOutput,
  pauseItem,
  type PauseInput,
} from "./pause-targets.ts";
import {
  editPlan,
  locateNamed,
  missingNamed,
  type Edit,
  type Plan,
  type PlansEnv,
} from "./plan-file.ts";
import { flagText, withAssets } from "./plan-options.ts";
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
type HoldOptions = {
  full: boolean;
  assets: string | undefined;
  plansDir: string | undefined;
};
function retryOptions({ assets, plansDir }: HoldOptions, directory = true): string {
  const args = [];
  if (assets !== undefined) args.push("--assets", quoted(assets));
  if (directory && plansDir !== undefined) args.push("--plans-dir", quoted(plansDir));
  return args.length === 0 ? "" : " " + args.join(" ");
}
export { quoted } from "./hold-args.ts";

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
    if (trimmed === "" || !pyPrintable(ref))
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
  options: HoldOptions,
): Edit {
  const shownName = pyRepr(name);
  const targetText =
    ref !== undefined && ref !== "" ? ref : item !== undefined && item !== "" ? item : key;
  const shownTarget = pyRepr(targetText);
  const board = `orch.py board --full --plans-dir ${quoted(dirname(path))}${retryOptions(options, false)}`;
  const error = `error: ${shownName} has no unique active pause matching ${shownTarget}`;
  if (records.size === 0) return { result: handled(1, [error, `action: ${board}`]) };
  const commands = [...records.keys()].map((scope) => {
    const shownScope = displayKey(scope);
    const space = shownScope.indexOf(" ");
    const kind = space < 0 ? shownScope : shownScope.slice(0, space);
    const value = space < 0 ? "" : shownScope.slice(space + 1);
    const flag = value === "" ? [] : [quoted(`--${kind}=${value}`)];
    return ["orch.py", "resume", "--plan", quoted(name), ...flag].join(" ") + retryOptions(options);
  });
  let decision = "confirm the intended scope with the owner, then run " + commands.join(" or ");
  if (!options.full && Array.from("action: " + decision).length > PLAN_LINE_MAX) {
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
  if (text === "" || !pyPrintable(reason))
    return fail(`invalid reason ${pyRepr(reason)}; use nonempty single-line text`);
  if (matches.length > 1)
    return fail(`ambiguous ref ${pyRepr(ref ?? "")}; use a repository-qualified ref`);
  const target = matches[0] ?? key;
  const lines = [
    `paused: ${scopeOf(plan.path, target)}`,
    ...pauseOutput(plan, target, input.due, input.full),
  ];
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
  options: HoldOptions,
): { edit: Edit; done: boolean } {
  if (matches.length !== 1)
    return {
      edit: unmatchedResume(name, plan.path, item, ref, key, records, options),
      done: false,
    };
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
  options: HoldOptions,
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
    const resumed = applyResume(plan, name, item, ref, requested.key, matches, records, options);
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
  inputEnv: PlansEnv,
): CommandResult {
  return guarded(() => {
    const { name, reason, item, ref, flags } = holdArgs(command, argv, inputEnv);
    const options = {
      full: flags.has("--full"),
      assets: flagText(flags, "--assets"),
      plansDir: flagText(flags, "--plans-dir"),
    };
    const env = withAssets(inputEnv, flags);
    const path = locateNamed(env, name, true, options.plansDir);
    if (path === undefined) {
      const missing = missingNamed(env, name, options.plansDir);
      return handled(1, [
        `error: plan ${pyRepr(name)} could not be found at ${pyRepr(missing)}`,
        `action: orch.py board --full${retryOptions(options)}`,
      ]);
    }
    const input = pauseHost(env, command, flags);
    return editPlan(env, path, (plan) =>
      decide(command, name, reason, plan, item, ref, input, options),
    );
  });
}
