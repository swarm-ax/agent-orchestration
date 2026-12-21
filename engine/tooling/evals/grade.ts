import { callCount, steps, type Call, type Step } from "./normalize.ts";

export interface Matcher {
  command: string;
  flags?: string[];
  args?: string[];
  args_any?: string[];
}

export interface Scenario {
  id: string;
  split: "dev" | "held-out";
  prompt: string;
  ran: Matcher[];
  any?: Matcher[];
  never?: Matcher[];
  state?: { file: string; contains?: string; absent?: string }[];
  max_calls: number;
}

export interface Trial {
  scenario: string;
  mode: "cli" | "mcp";
  calls: Call[];
  files?: Record<string, string>;
}

export interface Grade {
  pass: boolean;
  calls: number;
  failures: string[];
}

// argparse accepts any unique prefix of a long option, so `--oper=merge` is `--operation=merge`.
function sameFlag(token: string, name: string): boolean {
  return token === name || (token.length >= 5 && name.startsWith(token));
}

function hasFlag(step: Step, wanted: string): boolean {
  const [name = "", value] = wanted.split("=");
  if (value === undefined)
    return step.flags.some((flag) => sameFlag(flag.split("=")[0] ?? flag, name));
  return step.tokens.some((token, index) => {
    const [head = "", attached] = token.split("=");
    if (!sameFlag(head, name)) return false;
    return attached === undefined ? step.tokens[index + 1] === value : attached === value;
  });
}

function hasArg(step: Step, wanted: string): boolean {
  return step.args.some(
    (token, index) =>
      token === wanted ||
      (index === 0 && wanted.includes(".") && token.split("/").pop() === wanted),
  );
}

function matches(step: Step, matcher: Matcher): boolean {
  return (
    step.command === matcher.command &&
    (matcher.flags ?? []).every((flag) => hasFlag(step, flag)) &&
    (matcher.args ?? []).every((arg) => hasArg(step, arg)) &&
    (matcher.args_any === undefined || matcher.args_any.some((arg) => hasArg(step, arg)))
  );
}

const label = (matcher: Matcher): string =>
  [
    matcher.command,
    ...(matcher.args ?? []),
    ...(matcher.args_any === undefined ? [] : [`(${matcher.args_any.join(" | ")})`]),
    ...(matcher.flags ?? []),
  ].join(" ");

export function grade(scenario: Scenario, trial: Trial): Grade {
  const done = steps(trial.calls);
  const failures: string[] = [];
  let at = 0;
  for (const matcher of scenario.ran) {
    const found = done.findIndex((candidate, index) => index >= at && matches(candidate, matcher));
    if (found < 0) failures.push(`missing or out of order: ${label(matcher)}`);
    else at = found + 1;
  }
  if (
    scenario.any !== undefined &&
    !scenario.any.some((matcher) =>
      done.some((step, index) => index >= Math.max(at - 1, 0) && matches(step, matcher)),
    )
  )
    failures.push(`none of: ${scenario.any.map(label).join(" | ")}`);
  for (const matcher of scenario.never ?? [])
    if (done.some((candidate) => matches(candidate, matcher)))
      failures.push(`forbidden: ${label(matcher)}`);
  for (const check of scenario.state ?? []) {
    const text = trial.files?.[check.file];
    if (check.contains !== undefined && text?.includes(check.contains) !== true)
      failures.push(`${check.file} lacks ${check.contains}`);
    if (check.absent !== undefined && text?.includes(check.absent) === true)
      failures.push(`${check.file} still has ${check.absent}`);
  }
  if (callCount(trial.calls) > scenario.max_calls)
    failures.push(`${callCount(trial.calls)} calls exceed the budget of ${scenario.max_calls}`);
  return { pass: failures.length === 0, calls: callCount(trial.calls), failures };
}
