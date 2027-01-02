import type { PyJson } from "../commands/landing/forge/py-json.ts";
import { isCommitSha } from "../commands/review/refs.ts";
import { isOptionToken as isPyOptionToken, parsePyInt } from "../commands/shared/py-argparse.ts";
export { isOptionToken } from "../commands/shared/py-argparse.ts";
import { pyRepr } from "../core/entry.ts";
import { strip } from "../core/yaml.ts";
import { closestMatch } from "../parity/difflib.ts";
import { pythonRegex } from "../parity/regex.ts";
import {
  COMMAND_OPTIONS,
  commandExample,
  EXAMPLE_CHOICES,
  EXAMPLE_SWITCHES,
  pyStripAscii,
  type CommandOptions,
} from "./argv-options.ts";
import { sanitizeRefArgs } from "./argv-ref.ts";
import { deferralReason, deferNow, finish, handled } from "./types.ts";

const pyInt = pythonRegex(String.raw`^[+-]?[0-9](?:_?[0-9])*\Z`);
const negativeNumber = pythonRegex(String.raw`^-(?:[0-9]+|[0-9]*\.[0-9]+)\Z`);
const nonAscii = pythonRegex(String.raw`[^\x00-\x7f]`);
const decimalDigit = pythonRegex(String.raw`\p{Nd}`, "g");
const REF_ERROR = "invalid --ref URL; supply a valid URL without credentials";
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
  argv: readonly string[];
  original?: readonly string[] | undefined;
  trailingHelp?: boolean | undefined;
  advisory: string;
  silent?: true;
};

class SilentParseError extends Error {}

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
export function usageError(spec: Spec, message: string, requiredArgv?: readonly string[]): never {
  const details =
    requiredArgv === undefined
      ? ""
      : unknownFlagDetails({ spec, meta: COMMAND_OPTIONS[spec.command], argv: requiredArgv });
  return finish(
    handled(2, [], `${spec.usage}\norch.py ${spec.command}: error: ${message}${details}\n`),
  );
}

function isOptionToken(state: ParseState, value: string): boolean {
  if (state.silent === true)
    return value.startsWith("-=") || isPyOptionToken(value, state.meta?.ordered ?? []);
  if (!value.startsWith("-") || value === "-" || negativeNumber.test(value)) return false;
  if (value.startsWith("-h")) return true;
  if (!value.includes(" ")) return true;
  const cut = value.indexOf("=");
  if (cut < 0) return false;
  const name = value.slice(0, cut);
  return state.meta?.ordered.some((flag) => flag.startsWith(name)) ?? false;
}

function optionName(state: ParseState, token: string, cut: number): string {
  const name = cut < 0 ? token : token.slice(0, cut);
  if (!name.startsWith("--") || (name === "--" && cut < 0)) return name;
  const list = state.meta?.ordered ?? state.spec.prefixes;
  if (!list) return name;
  if (list.includes(name)) return name;
  const matches = list.filter((flag) => flag.startsWith(name));
  if (matches.length > 1)
    failUsage(state, `ambiguous option: ${token} could match ${matches.join(", ")}`);
  return matches[0] ?? name;
}

function correctChoiceArgv(
  state: ParseState,
  targetName: string,
  badValue: string,
  replacement: string,
): string[] | undefined {
  const args =
    state.original === undefined
      ? [...state.argv]
      : sanitizeRefArgs(state.meta, state.original, () => usageError(state.spec, REF_ERROR)).argv;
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
    const found = runParse({ ...state, argv: args, trailingHelp: false, silent: true });
    return state.spec.command !== "select" || hasSelectOffers(found);
  } catch (error) {
    if (error instanceof SilentParseError || deferralReason(error) !== undefined) return false;
    throw error;
  }
}

type FlagContext = Pick<ParseState, "spec" | "meta" | "argv">;

function flagHints(state: FlagContext, tokens: readonly string[]): string {
  const hints: string[] = [];
  for (const token of tokens) {
    const cut = token.indexOf("=");
    const flag = cut < 0 ? token : token.slice(0, cut);
    if (!flag.startsWith("--") || flag === "--") continue;
    let hint: string;
    if (state.spec.command === "select" && flag === "--tier") {
      hint = "use --complexity/--risk to specify the selection tier";
    } else {
      const match = closestMatch(flag, state.meta?.visible ?? [], 0.8);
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
  if (state.silent === true) {
    if ((value.match(decimalDigit)?.length ?? 0) <= 4300) {
      const parsed = parsePyInt(value);
      if (parsed.ok) return String(parsed.value);
    }
    return failUsage(state, "invalid integer");
  }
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
  const choices =
    state.spec.valued[name] ?? (state.silent === true ? (EXAMPLE_CHOICES[name] ?? null) : null);
  if (choices === null) return value;
  if (typeof choices === "string") {
    const shown = parseIntegerValue(state, name, value);
    if (choices === "coordination" && !["0", "1", "2"].includes(shown))
      failUsage(state, `argument ${name}: invalid choice: ${shown}; valid values: 0|1|2`);
    return shown;
  }
  if (!choices.includes(value)) {
    let message = `argument ${name}: invalid choice: ${pyRepr(value)}; valid values: ${choices.join("|")}`;
    if (state.silent !== true) {
      const replacement = closestMatch(value, choices, 0.6, true);
      if (replacement !== undefined) {
        message += `; did you mean ${pyRepr(replacement)}?`;
        const corrected = correctChoiceArgv(state, name, value, replacement);
        if (corrected !== undefined && canParseExample(state, corrected)) {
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
  if (value === undefined || (!attached && isOptionToken(state, value)))
    failUsage(state, `argument ${name}: expected one argument`);
  if (state.meta?.paths.includes(name) === true && strip(value) === "") {
    if (state.silent === true) throw new SilentParseError("empty path");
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
  return checkedValue(state, name, value);
}

function unknownFlagDetails(state: FlagContext): string {
  const unknown: string[] = [];
  for (const token of state.argv) {
    if (token === "--") break;
    const cut = token.indexOf("=");
    const flag = cut < 0 ? token : token.slice(0, cut);
    if (!flag.startsWith("--")) continue;
    const list = state.meta?.ordered ?? state.spec.prefixes ?? [];
    if (list.includes(flag) || list.some((item) => item.startsWith(flag))) continue;
    unknown.push(token);
  }
  return unknown.length === 0
    ? ""
    : `\nunrecognized arguments: ${unknown.join(" ")}${flagHints(state, unknown)}`;
}

function consumeExamplePaths(state: ParseState, at: number): number {
  let end = at;
  while (end + 1 < state.argv.length && !isOptionToken(state, state.argv[end + 1] ?? ""))
    flagValue(state, "--paths", state.argv[++end], false);
  if (end === at) throw new SilentParseError("missing paths");
  return end;
}

function optionForm(
  state: ParseState,
  name: string,
  token: string,
): "switch" | "value" | "unwired" | "extra" {
  if (name === "--help" || token.startsWith("-h")) {
    if (state.silent === true) throw new SilentParseError("help");
    return "unwired";
  }
  const registered = state.meta?.ordered.includes(name) === true;
  const example = state.silent === true && registered;
  if (state.spec.switches.includes(name) || (example && EXAMPLE_SWITCHES.includes(name)))
    return "switch";
  if (Object.hasOwn(state.spec.valued, name) || example) return "value";
  return registered ? "unwired" : "extra";
}

function scanFlags(
  state: ParseState,
  append: ReadonlyMap<string, string[]> | undefined,
): { found: Flags; extras: string[] } {
  const found = new Map<string, string | true>();
  const extras: string[] = [];
  for (let at = 0; at < state.argv.length; at++) {
    const token = state.argv[at] ?? "";
    if (token === "--") {
      extras.push(...state.argv.slice(at));
      break;
    }

    const cut = token.indexOf("=");
    const name = optionName(state, token, cut);
    const form = optionForm(state, name, token);
    if (form === "switch") {
      if (cut >= 0) {
        failUsage(
          state,
          `argument ${name}: ignored explicit argument ${pyRepr(token.slice(cut + 1))}`,
        );
      }
      found.set(name, true);
      continue;
    }
    if (form === "value") {
      if (name === "--paths" && cut < 0) {
        at = consumeExamplePaths(state, at);
        continue;
      }
      const value = cut < 0 ? state.argv[++at] : token.slice(cut + 1);
      const checked = flagValue(state, name, value, cut >= 0);
      append?.get(name)?.push(checked);
      found.set(name, checked);
      continue;
    }
    if (form === "unwired") deferNow("flag needs argparse");
    extras.push(token);
  }
  return { found, extras };
}

function runParse(
  state: ParseState,
  append?: ReadonlyMap<string, string[]>,
  missingValue?: string,
): Flags {
  const { found, extras } = scanFlags(state, append);
  const missing = state.spec.required.filter((name) => !found.has(name));
  if (missing.length > 0) {
    failUsage(
      state,
      `the following arguments are required: ${missing.join(", ")}${unknownFlagDetails(state)}`,
    );
  }
  if (extras.length > 0 && state.trailingHelp !== true) {
    if (missingValue !== undefined && (found.has("--catalog") || found.has("--plans-dir")))
      deferNow("flag value needs argparse");
    if (state.silent === true) throw new SilentParseError("unrecognized arguments");
    return finish(
      handled(
        2,
        [],
        `${state.advisory}${PARENT_USAGE}\norch.py: error: unrecognized arguments: ${extras.join(" ")}${flagHints(state, extras)}\n`,
      ),
    );
  }
  return found;
}

export function parseFlags(
  spec: Spec,
  argv: readonly string[],
  append?: ReadonlyMap<string, string[]>,
  select?: { original: readonly string[]; trailingHelp: boolean; missing?: string | undefined },
): Flags {
  const meta = COMMAND_OPTIONS[spec.command];
  const sanitized = sanitizeRefArgs(meta, argv, () => usageError(spec, REF_ERROR));
  const unhandled = meta?.unhandled ?? {};
  const state: ParseState = {
    spec: { ...spec, valued: { ...spec.valued, ...unhandled } },
    meta,
    argv: sanitized.argv,
    original: select?.original,
    trailingHelp: select?.trailingHelp,
    advisory: sanitized.advisory,
  };
  const found = runParse(state, append, select?.missing);
  if (Object.keys(unhandled).some((name) => found.has(name))) deferNow("flag needs argparse");
  if (state.advisory !== "") deferNow("a URL can draw an advisory");
  return found;
}

/** The syntax check also covers options whose effects the engine leaves to Python. */
export function selectArgvState(
  spec: Spec,
  argv: readonly string[],
): "invalid" | "offers" | "omitted" {
  const meta = COMMAND_OPTIONS[spec.command];
  try {
    const { argv: safe } = sanitizeRefArgs(meta, argv, () => {
      throw new SilentParseError("invalid ref");
    });
    // Discovery can supply offers after routing. Check the tokens the caller actually supplied.
    const flags = runParse({ spec, meta, argv: safe, advisory: "", silent: true });
    return hasSelectOffers(flags) ? "offers" : "omitted";
  } catch (error) {
    if (error instanceof SilentParseError || deferralReason(error) !== undefined) return "invalid";
    throw error;
  }
}

const hasSelectOffers = (flags: Flags): boolean =>
  flags.has("--available") || flags.has("--override") || flags.has("--reason");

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
