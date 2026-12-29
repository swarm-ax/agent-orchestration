import { pyRepr } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { skillFile } from "../../skill-dir.ts";
import { shellQuote } from "../../supervision/text.ts";
import { closestMatch } from "../ledger/log-refusals.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { helpText } from "../shared/help.ts";
import { isAmbiguousArgparseValue, isArgparseValue, isAsciiText, type Parsed } from "./args.ts";
import { unrecognized } from "./snapshot-tick-hints.ts";

export { isThreadId, lexical, pathArg, pathFlag, type Parsed } from "./args.ts";

const VALUED = ["--mine", "--from", "--snapshot", "--plans-dir", "--now"];
const SWITCHES = ["--managed", "--full"];
const PATHS = ["--snapshot", "--plans-dir"];
const UNPORTED = ["--repo", "--repo-dir", "--assets", "--idempotency-key"];
const ALL_LONG = [...VALUED, ...SWITCHES, ...UNPORTED];
const VISIBLE = ["-h", "--help", ...VALUED, ...SWITCHES, "--repo", "--assets"];
const HARNESSES = ["codex", "t3"];
const USAGE = "usage: orch.py tick [options]";
const ROOT = "usage: orch.py [-h] <command> ...";

const tickCommand = (...args: string[]): string =>
  ["python3", skillFile("scripts/orch.py"), "tick", ...args].map(shellQuote).join(" ");

const usage = (problem: string, top = false): SelectionResult =>
  handled(
    2,
    [],
    top ? `${ROOT}\norch.py: error: ${problem}\n` : `${USAGE}\norch.py tick: error: ${problem}\n`,
  );

const emptyPathError = (flag: string): SelectionResult =>
  handled(1, [
    `error: ${flag} requires a non-empty path`,
    `error: 1 problem(s); action: supply a non-empty path to ${flag}; see ${tickCommand("--help")}`,
  ]);

function isAbbreviatedOption(token: string): boolean {
  const name = token.split("=", 1)[0] ?? "";
  return (
    name.startsWith("--") &&
    token !== "--" &&
    name !== "--help" &&
    !ALL_LONG.includes(name) &&
    (ALL_LONG.some((opt) => opt.startsWith(name)) || "--help".startsWith(name))
  );
}

type ParseState = {
  argv: readonly string[];
  vars: NodeJS.ProcessEnv;
  plain: boolean;
  validateExample: boolean;
  flags: Map<string, string | true>;
  positionals: string[];
  extras: string[];
  runEnded: boolean;
  at: number;
};

function invalidHarness(state: ParseState, glued: boolean, value: string): SelectionResult {
  const problem = `argument --from: invalid choice: ${pyRepr(value)}; valid values: codex|t3`;
  const match = closestMatch(value, HARNESSES);
  if (match === undefined || !state.validateExample) return usage(problem);
  const corrected = [...state.argv];
  corrected[state.at] = glued ? `--from=${match}` : match;
  const check = parseTickArgs(corrected, state.vars, false);
  const fix = "flags" in check ? `\ncorrected example: ${tickCommand(...corrected)}` : "";
  return usage(`${problem}; did you mean ${pyRepr(match)}?${fix}`);
}

function readTickValued(
  state: ParseState,
  name: string,
  cut: number,
  token: string,
): SelectionResult | undefined {
  const value = cut < 0 ? state.argv[++state.at] : token.slice(cut + 1);
  if (value !== undefined && cut < 0 && isAmbiguousArgparseValue(value)) {
    return deferNow("flag value needs argparse");
  }
  if (value === undefined || (cut < 0 && !isArgparseValue(value))) {
    return state.plain
      ? usage(`argument ${name}: expected one argument`)
      : deferNow("flag value needs argparse");
  }
  if (PATHS.includes(name) && strip(value) === "") {
    return state.plain && isAsciiText(value)
      ? emptyPathError(name)
      : deferNow("empty path is an argparse error");
  }
  if (name === "--from" && !HARNESSES.includes(value)) {
    return state.plain && isAsciiText(value)
      ? invalidHarness(state, cut >= 0, value)
      : deferNow("harness choice needs argparse");
  }
  state.flags.set(name, value);
  return undefined;
}

function readTickOption(state: ParseState, token: string): SelectionResult | undefined {
  state.runEnded = state.positionals.length > 0;
  const cut = token.indexOf("=");
  const name = cut < 0 ? token : token.slice(0, cut);
  if ((name === "--help" || name === "-h") && state.plain && isAsciiText(token))
    return usage(`argument -h/--help: ignored explicit argument ${pyRepr(token.slice(cut + 1))}`);
  if (!ALL_LONG.includes(name)) {
    if (!isAsciiText(token) || name.startsWith("-h") || name === "--help" || token.startsWith("-="))
      deferNow("flag needs argparse");
    state.extras.push(token);
    return undefined;
  }
  if (UNPORTED.includes(name)) deferNow("flag needs argparse");
  if (SWITCHES.includes(name)) {
    if (cut >= 0) {
      return state.plain && isAsciiText(token)
        ? usage(`argument ${name}: ignored explicit argument ${pyRepr(token.slice(cut + 1))}`)
        : deferNow("flag needs argparse");
    }
    state.flags.set(name, true);
    return undefined;
  }
  return readTickValued(state, name, cut, token);
}

function pushRemainder(state: ParseState, token: string): void {
  const target = state.runEnded ? state.extras : state.positionals;
  if (state.runEnded) target.push(token);
  for (let rest = state.at + 1; rest < state.argv.length; rest++)
    target.push(state.argv[rest] ?? "");
}

/** Exact `tick` options and argparse-compatible syntax replies before host reads. */
export function parseTickArgs(
  argv: readonly string[],
  vars: NodeJS.ProcessEnv,
  validateExample = true,
): Parsed | SelectionResult {
  if (argv.some((token) => token.includes("\0"))) deferNow("NUL byte cannot come from a shell");
  if (argv.some(isAbbreviatedOption)) deferNow("flag needs argparse");
  const help = helpText("tick", ["--help"], vars);
  const state: ParseState = {
    argv,
    vars,
    plain: help !== undefined,
    validateExample,
    flags: new Map<string, string | true>(),
    positionals: [],
    extras: [],
    runEnded: false,
    at: 0,
  };
  for (; state.at < argv.length; state.at++) {
    const token = argv[state.at] ?? "";
    if (token === "--") {
      pushRemainder(state, token);
      break;
    }
    if (token === "-h" || token === "--help") {
      return help !== undefined
        ? { kind: "handled", exitCode: 0, stdout: help, stderr: "" }
        : deferNow("flag needs argparse");
    }
    if (isAmbiguousArgparseValue(token)) return deferNow("flag value needs argparse");
    if (isArgparseValue(token)) {
      (state.runEnded ? state.extras : state.positionals).push(token);
      continue;
    }
    const err = readTickOption(state, token);
    if (err !== undefined) return err;
  }
  if (state.extras.length > 0) {
    if (!state.plain || state.extras.some((t) => !isAsciiText(t) || t === "--"))
      return deferNow("positional or short flag needs argparse");
    return usage(unrecognized(state.extras, VISIBLE, tickCommand("--help")), true);
  }
  return { flags: state.flags, positionals: state.positionals };
}
