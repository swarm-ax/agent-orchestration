import { shellQuote } from "../commands-dispatch/pycompat.ts";
import type { PyJson } from "../commands/landing/forge/py-json.ts";
import { isCommitSha } from "../commands/review/refs.ts";
import { Deferral as CommandDeferral } from "../commands/shared/result.ts";
import { pyRepr } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { stripUrlCredentials } from "../plan-catalog/ref-credentials.ts";
import { skillFile } from "../skill-dir.ts";
import {
  COMMAND_OPTIONS,
  closeMatches,
  pyStripAscii,
  uniqueCloseChoice,
  type CommandOptions,
} from "./argv-options.ts";
import { deferNow, finish, handled } from "./types.ts";

const pyInt = pythonRegex(String.raw`^[+-]?[0-9](?:_?[0-9])*\Z`);
const negativeNumber = pythonRegex(String.raw`^-(?:[0-9]+|[0-9]*\.[0-9]+)\Z`);
const nonAscii = pythonRegex(String.raw`[^\x00-\x7f]`);
const REF_ADVISORY = "advisory: removed URL credentials or forge query/fragment from --ref\n";
const PARENT_USAGE = "usage: orch.py [-h] <command> ...";

/** "coordination" is 0|1|2, "digits" an int. */
type Choices = readonly string[] | "coordination" | "digits" | null;

export type Spec = {
  command: string;
  usage: string;
  valued: Readonly<Record<string, Choices>>;
  switches: readonly string[];
  required: readonly string[];
  /** Kept for caller compatibility; `usageError` formats argparse diagnostics directly. */
  strict?: true;
  /** In argparse declaration order, including competing spellings we leave to Python. */
  prefixes?: readonly string[];
};

export type Flags = ReadonlyMap<string, string | true>;

type ParseState = {
  spec: Spec;
  meta: CommandOptions | undefined;
  rawArgv: readonly string[];
  argv: string[];
  advisory: string;
  silent?: true;
};

class SilentParseError extends Error {}

const commandExample = (command: string, args: readonly string[]): string =>
  ["python3", skillFile("scripts/orch.py"), command, ...args].map(shellQuote).join(" ");

function failUsage(state: ParseState, message: string): never {
  if (state.silent === true) throw new SilentParseError(message);
  return finish(
    handled(
      2,
      [],
      `${state.advisory}${state.spec.usage}\norch.py ${state.spec.command}: error: ${message}\n`,
    ),
  );
}

/** The argparse error exit: usage and message on stderr, status 2. */
export function usageError(spec: Spec, message: string): never {
  return finish(handled(2, [], `${spec.usage}\norch.py ${spec.command}: error: ${message}\n`));
}

function isOptionToken(value: string): boolean {
  if (!value.startsWith("-") || value === "-") return false;
  if (negativeNumber.test(value)) return false;
  return !value.includes(" ");
}

function optionName(state: ParseState, token: string, cut: number): string {
  const name = cut < 0 ? token : token.slice(0, cut);
  if (!name.startsWith("--") || name.length < 3) return name;
  const list = state.meta?.ordered ?? state.spec.prefixes;
  if (!list) return name;
  if (list.includes(name)) return name;
  const matches = list.filter((flag) => flag.startsWith(name));
  if (matches.length > 1)
    failUsage(state, `ambiguous option: ${token} could match ${matches.join(", ")}`);
  return matches[0] ?? name;
}

function isRefFlag(flag: string, meta: CommandOptions | undefined): boolean {
  if (!flag.startsWith("--r")) return false;
  if (flag === "--ref") return true;
  if (meta?.ordered.includes(flag) === true) return false;
  const matches = meta?.ordered.filter((item) => item.startsWith(flag)) ?? [];
  return matches.includes("--ref") || (matches.length === 0 && flag.startsWith("--ref"));
}

function sanitizeRefArgs(
  spec: Spec,
  argv: readonly string[],
): { argv: string[]; advisory: string } {
  const meta = COMMAND_OPTIONS[spec.command];
  const out = [...argv];
  let advisory = "";
  for (let i = 0; i < out.length; i++) {
    const token = out[i] ?? "";
    if (token === "--") break;
    const cut = token.indexOf("=");
    const flag = cut < 0 ? token : token.slice(0, cut);
    if (!isRefFlag(flag, meta)) continue;
    let target = i;
    let value: string;
    if (cut >= 0) {
      value = token.slice(cut + 1);
    } else {
      i += 1;
      if (i >= out.length || (out[i] ?? "").startsWith("-")) continue;
      target = i;
      value = out[i] ?? "";
    }
    let safe: string;
    try {
      safe = stripUrlCredentials(value);
    } catch {
      usageError(spec, "invalid --ref URL; supply a valid URL without credentials");
    }
    if (safe !== value) {
      out[target] = cut >= 0 ? `${flag}=${safe}` : safe;
      advisory = REF_ADVISORY;
    }
  }
  return { argv: out, advisory };
}

function correctChoiceArgv(
  state: ParseState,
  targetName: string,
  badValue: string,
  replacement: string,
): string[] | undefined {
  const args = [...state.argv];
  for (let i = 0; i < args.length; i++) {
    const token = args[i] ?? "";
    if (token === "--") break;
    const cut = token.indexOf("=");
    const resolved = optionName(state, token, cut);
    if (resolved !== targetName) {
      if (cut < 0 && Object.hasOwn(state.spec.valued, resolved)) i += 1;
      continue;
    }
    if (cut < 0 && i + 1 >= args.length) continue;
    const raw = cut >= 0 ? token.slice(cut + 1) : (args[i + 1] ?? "");
    if (raw !== badValue) {
      if (cut < 0) i += 1;
      continue;
    }
    if (cut >= 0) args[i] = `${token.slice(0, cut)}=${replacement}`;
    else args[i + 1] = replacement;
    return args;
  }
  return undefined;
}

function canParseExample(state: ParseState, args: readonly string[]): boolean {
  try {
    const { found } = runParse({ ...state, argv: [...args], silent: true });
    if (
      state.spec.command === "select" &&
      !found.has("--available") &&
      (!found.has("--override") || !found.has("--reason"))
    )
      return false;
    return true;
  } catch (error) {
    if (error instanceof SilentParseError || error instanceof CommandDeferral) return false;
    throw error;
  }
}

function flagHints(state: ParseState, tokens: readonly string[]): string {
  const hints: string[] = [];
  for (const token of tokens) {
    const cut = token.indexOf("=");
    const flag = cut < 0 ? token : token.slice(0, cut);
    if (!flag.startsWith("--") || flag === "--") continue;
    let hint: string;
    if (state.spec.command === "select" && flag === "--tier") {
      hint = "use --complexity/--risk to specify the selection tier";
    } else {
      const match = closeMatches(flag, state.meta?.visible ?? [], 1, 0.8)[0]?.choice;
      hint =
        match !== undefined
          ? `unknown flag ${pyRepr(flag)}; did you mean ${pyRepr(match)}?`
          : `see ${commandExample(state.spec.command, ["--help"])} for supported flags`;
    }
    if (!hints.includes(hint)) hints.push(hint);
  }
  return hints.map((hint) => "\n" + hint).join("");
}

function parseIntegerValue(state: ParseState, name: string, value: string): string {
  if (nonAscii.test(value)) deferNow("integer text");
  const trimmed = pyStripAscii(value);
  if (!pyInt.test(trimmed))
    failUsage(state, `argument ${name}: invalid int value: ${pyRepr(value)}`);
  const digits = trimmed.replaceAll("_", "");
  const unsigned = digits.startsWith("+") || digits.startsWith("-") ? digits.slice(1) : digits;
  if (unsigned.length > 4300)
    failUsage(state, `argument ${name}: invalid int value: ${pyRepr(value)}`);
  return BigInt(digits).toString();
}

function checkedValue(state: ParseState, name: string, value: string): string {
  const choices = state.spec.valued[name] ?? null;
  if (choices === "coordination" || choices === "digits") {
    const shown = parseIntegerValue(state, name, value);
    if (choices === "coordination" && !["0", "1", "2"].includes(shown))
      failUsage(state, `argument ${name}: invalid choice: ${shown}; valid values: 0|1|2`);
    return shown;
  }
  if (Array.isArray(choices) && !choices.includes(value)) {
    let message = `argument ${name}: invalid choice: ${pyRepr(value)}; valid values: ${choices.join("|")}`;
    if (state.silent !== true) {
      const replacement = uniqueCloseChoice(value, choices);
      if (replacement !== undefined) {
        message += `; did you mean ${pyRepr(replacement)}?`;
        const corrected = correctChoiceArgv(state, name, value, replacement);
        if (corrected !== undefined && canParseExample(state, corrected)) {
          // `select.ts` strips trailing `--help`/`-h` before calling `parseFlags`, so this
          // module cannot tell whether Python's `_parse_example` aborted on `--help`.
          if (state.spec.command === "select") deferNow("invalid choice");
          message += `\ncorrected example: ${commandExample(state.spec.command, corrected)}`;
        }
      }
    }
    failUsage(state, message);
  }
  return value;
}

function flagValue(
  state: ParseState,
  name: string,
  value: string | undefined,
  attached: boolean,
): string {
  if (value === undefined || (!attached && isOptionToken(value)))
    failUsage(state, `argument ${name}: expected one argument`);
  if (state.meta?.paths.includes(name) === true && state.silent !== true) {
    if (nonAscii.test(value) && value.trim() === "") deferNow("an empty path needs Python");
    if (pyStripAscii(value) === "") {
      const help = commandExample(state.spec.command, ["--help"]);
      return finish({
        kind: "handled",
        exitCode: 1,
        stdout:
          `error: ${name} requires a non-empty path\n` +
          `error: 1 problem(s); action: supply a non-empty path to ${name}; see ${help}\n`,
        stderr: state.advisory,
      });
    }
  }
  return checkedValue(state, name, value);
}

function unknownFlagsBeforeEnd(state: ParseState): string[] {
  const unknown: string[] = [];
  for (const token of state.rawArgv) {
    if (token === "--") break;
    const cut = token.indexOf("=");
    const flag = cut < 0 ? token : token.slice(0, cut);
    if (!flag.startsWith("--")) continue;
    const list = state.meta?.ordered ?? state.spec.prefixes ?? [];
    if (list.includes(flag) || list.some((item) => item.startsWith(flag))) continue;
    unknown.push(token);
  }
  return unknown;
}

function runParse(
  state: ParseState,
  append?: ReadonlyMap<string, string[]>,
): { found: Flags; extras: string[] } {
  const found = new Map<string, string | true>();
  const extras: string[] = [];
  for (let at = 0; at < state.argv.length; at++) {
    const token = state.argv[at] ?? "";
    if (token === "--") {
      extras.push(...state.argv.slice(at));
      break;
    }
    if (token === "-h" || (token.startsWith("-h") && !token.startsWith("--")))
      deferNow("flag needs argparse");
    const cut = token.indexOf("=");
    const name = optionName(state, token, cut);
    if (state.spec.switches.includes(name)) {
      if (cut >= 0) {
        failUsage(
          state,
          `argument ${name}: ignored explicit argument ${pyRepr(token.slice(cut + 1))}`,
        );
      }
      found.set(name, true);
      continue;
    }
    if (Object.hasOwn(state.spec.valued, name)) {
      const value = cut < 0 ? state.argv[++at] : token.slice(cut + 1);
      const checked = flagValue(state, name, value, cut >= 0);
      append?.get(name)?.push(checked);
      found.set(name, checked);
      continue;
    }
    if (state.meta?.ordered.includes(name) === true) deferNow("flag needs argparse");
    extras.push(token);
  }
  const missing = state.spec.required.filter((name) => !found.has(name));
  if (missing.length > 0) {
    let message = `the following arguments are required: ${missing.join(", ")}`;
    const unknown = unknownFlagsBeforeEnd(state);
    if (unknown.length > 0)
      message += `\nunrecognized arguments: ${unknown.join(" ")}${flagHints(state, unknown)}`;
    failUsage(state, message);
  }
  if (extras.length > 0) {
    if (state.silent === true) throw new SilentParseError("unrecognized arguments");
    return finish(
      handled(
        2,
        [],
        `${state.advisory}${PARENT_USAGE}\norch.py: error: unrecognized arguments: ${extras.join(" ")}${flagHints(state, extras)}\n`,
      ),
    );
  }
  return { found, extras };
}

export function parseFlags(
  spec: Spec,
  argv: readonly string[],
  append?: ReadonlyMap<string, string[]>,
): Flags {
  const sanitized = sanitizeRefArgs(spec, argv);
  const state: ParseState = {
    spec,
    meta: COMMAND_OPTIONS[spec.command],
    rawArgv: sanitized.argv,
    argv: sanitized.argv,
    advisory: sanitized.advisory,
  };
  const { found } = runParse(state, append);
  if (state.advisory !== "") deferNow("a URL can draw an advisory");
  return found;
}

/** A string flag value; an absent flag reads as "" like Python's falsy `None`. */
export function text(flags: Flags, name: string): string {
  const value = flags.get(name);
  return typeof value === "string" ? value : "";
}

export type ReviewRange = {
  base: string;
  head: string;
  final: boolean;
  reservation?: Map<string, PyJson>;
  /** The correction author scan observed a distinct foreign scope row. */
  scopeShadowed?: true;
  families?: string[];
  usable?: string[];
};

export function reviewRangeFlags(flags: Flags): ReviewRange | undefined {
  const base = text(flags, "--base");
  const head = text(flags, "--head");
  const final = flags.has("--final-review");
  if (!base && !head && !final) return undefined;
  const from = !final && !flags.has("--base") ? "HEAD" : base;
  const to = !final && !flags.has("--head") ? "HEAD" : head;
  if (
    ((final || from !== "HEAD") && !isCommitSha(from.toLowerCase())) ||
    (to !== "HEAD" && !isCommitSha(to.toLowerCase())) ||
    !text(flags, "--ref") ||
    !text(flags, "--implementer") ||
    !["", "reviewer"].includes(text(flags, "--role")) ||
    ["--surface-rule", "--prefer-family"].some((name) => flags.has(name))
  )
    return deferNow("select review target needs Python");
  return { base: from, head: to, final };
}
