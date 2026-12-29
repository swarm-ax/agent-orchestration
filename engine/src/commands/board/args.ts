import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { printableAnswer } from "../landing/forge/forge-text.ts";
import { deferNow } from "../selection/types.ts";

export type Parsed = { flags: ReadonlyMap<string, string | true>; positionals: string[] };
export type ParseOptions = {
  /** Plain `store` / `store_true` flags where argparse keeps the last occurrence. */
  lastWins?: readonly string[];
  /** Allowed values checked on every occurrence before a repeated flag overwrites it. */
  choices?: Readonly<Record<string, readonly string[]>>;
};

export const THREAD_ID_MAX = 200;
const nonAscii = pythonRegex(String.raw`[^\x20-\x7e]`);
const unicode = pythonRegex(String.raw`[^\x00-\x7f]`);
const unfit = pythonRegex(String.raw`[\s,|]`);
const ascii = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const negative = pythonRegex(String.raw`^-?(?:[0-9]+|[0-9]*\.[0-9]+)\Z`);
const whitespace = pythonRegex(String.raw`\s`);
const dashNumberPrefix = pythonRegex(String.raw`^-(?:[0-9]|\.)`);
/** `.` or `..` segments, `//` and a trailing slash: forms Python's path functions treat differently. */
export const lexical = pythonRegex(String.raw`(^|/)\.\.?(/|$)|//|/$`);

/** Whether argparse treats `token` as an option value or positional rather than a flag. */
export const isArgparseValue = (token: string): boolean =>
  !token.startsWith("-") || token === "-" || negative.test(token);

/** Whether a dash-prefixed token may still be treated as a value or positional by Python argparse. */
export const isAmbiguousArgparseValue = (token: string): boolean =>
  token.startsWith("-") &&
  !isArgparseValue(token) &&
  (!isAsciiText(token) || whitespace.test(token) || dashNumberPrefix.test(token));

/** Whether `value` contains only printable ASCII characters. */
export const isAsciiText = (value: string): boolean => ascii.test(value);

type FlagSpec = {
  valued: readonly string[];
  switches: readonly string[];
  paths: readonly string[];
  options: ParseOptions;
};

function readOptionValue(
  token: string,
  cut: number,
  name: string,
  next: () => string | undefined,
  spec: FlagSpec,
): string {
  if (!spec.valued.includes(name)) deferNow("flag needs argparse");
  const value = cut < 0 ? next() : token.slice(cut + 1);
  if (value === undefined || (cut < 0 && value.startsWith("-"))) {
    deferNow("flag value needs argparse");
  }
  if (spec.paths.includes(name) && strip(value) === "") deferNow("empty path is an argparse error");
  const allowed = spec.options.choices?.[name];
  if (allowed !== undefined && !allowed.includes(value)) deferNow("flag value needs argparse");
  return value;
}

/**
 * Exact long flags with at most one contiguous run of positionals. Abbreviations, `--help`, `-x`
 * tokens, `--`, repeated flags outside `options.lastWins`, flag values that start with `-` and
 * positionals split by a flag all defer to argparse.
 */
export function parseArgs(
  argv: readonly string[],
  valued: readonly string[],
  switches: readonly string[],
  paths: readonly string[] = [],
  options: ParseOptions = {},
): Parsed {
  if (argv.some((token) => token.includes("\0"))) deferNow("NUL byte cannot come from a shell");
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  const lastWins = options.lastWins ?? [];
  const spec: FlagSpec = { valued, switches, paths, options };
  let runEnded = false;
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (!token.startsWith("--")) {
      if (token.startsWith("-") || runEnded) deferNow("positional or short flag needs argparse");
      positionals.push(token);
      continue;
    }
    runEnded = positionals.length > 0;
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    if (flags.has(name) && !lastWins.includes(name)) deferNow("repeated flag needs argparse");
    if (switches.includes(name) && cut < 0) flags.set(name, true);
    else
      flags.set(
        name,
        readOptionValue(token, cut, name, () => argv[++at], spec),
      );
  }
  return { flags, positionals };
}

/** A path flag's value; `~` needs the home directory (an empty path already deferred in parsing). */
export function pathFlag(parsed: Parsed, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? pathArg(value) : undefined;
}

/** A positional path argument; `~` and `//` forms need Python's expanduser and normpath. */
export function pathArg(value: string): string {
  if (value.startsWith("~") || value.startsWith("//")) deferNow("path form needs Python");
  return value;
}

/** `_thread_id` with the default limit. Only the T3 snapshot entry opts into Unicode. */
export function isThreadId(value: string, t3Snapshot = false, max = THREAD_ID_MAX): boolean {
  if (t3Snapshot && unicode.test(value)) {
    if (!value.isWellFormed()) deferNow("lone surrogate");
    if (Array.from(value).length > max || unfit.test(value)) return false;
    const printable = printableAnswer(value, true);
    if (printable === undefined) deferNow("non-ASCII conversation ID");
    return printable;
  }
  if (nonAscii.test(value)) deferNow("non-ASCII conversation ID");
  return value.length > 0 && value.length <= max && !unfit.test(value);
}
