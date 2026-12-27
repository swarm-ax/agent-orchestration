import { pythonRegex } from "../../parity/regex.ts";
import { printableAnswer } from "../landing/forge/forge-text.ts";
import { deferNow, readFlags } from "../selection/types.ts";

export type Parsed = { flags: ReadonlyMap<string, string | true>; positionals: string[] };

export const THREAD_ID_MAX = 200;
const nonAscii = pythonRegex(String.raw`[^\x20-\x7e]`);
const unicode = pythonRegex(String.raw`[^\x00-\x7f]`);
const unfit = pythonRegex(String.raw`[\s,|]`);
/** `.` or `..` segments, `//` and a trailing slash: forms Python's path functions treat differently. */
export const lexical = pythonRegex(String.raw`(^|/)\.\.?(/|$)|//|/$`);

/**
 * Exact long flags with at most one contiguous run of positionals. Abbreviations, `--help`, `-x`
 * tokens, `--`, repeated flags, flag values that start with `-` and positionals split by a flag
 * all defer to argparse.
 */
export function parseArgs(
  argv: readonly string[],
  valued: readonly string[],
  switches: readonly string[],
  paths: readonly string[] = [],
): Parsed {
  if (argv.some((token) => token.includes("\0"))) deferNow("NUL byte cannot come from a shell");
  const tokens: string[] = [];
  const positionals: string[] = [];
  const seen = new Set<string>();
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
    if (seen.has(name)) deferNow("repeated flag needs argparse");
    seen.add(name);
    tokens.push(token);
    let value = cut < 0 ? undefined : token.slice(cut + 1);
    if (valued.includes(name) && cut < 0) {
      value = argv[++at];
      if (value === undefined || value.startsWith("-")) deferNow("flag value needs argparse");
      tokens.push(value);
    }
    if (paths.includes(name) && value?.trim() === "") deferNow("empty path is an argparse error");
  }
  return { flags: readFlags(tokens, valued, switches), positionals };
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
