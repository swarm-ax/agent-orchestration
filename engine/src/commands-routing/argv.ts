import { pythonRegex } from "../parity/regex.ts";
import { deferNow, finish, handled } from "./types.ts";

const digits = pythonRegex("^[0-9]+$");

/** String choices defer on a bad value (argparse adds a "did you mean" hint); "coordination" is 0|1|2, "digits" an int. */
type Choices = readonly string[] | "coordination" | "digits" | null;

export type Spec = {
  command: string;
  usage: string;
  valued: Readonly<Record<string, Choices>>;
  switches: readonly string[];
  required: readonly string[];
};

export type Flags = ReadonlyMap<string, string | true>;

/** The argparse error exit: usage and message on stderr, status 2. */
export function usageError(spec: Spec, message: string): never {
  return finish(handled(2, [], `${spec.usage}\norch.py ${spec.command}: error: ${message}\n`));
}

/** What argparse's `type` and `choices` make of one value; its "did you mean" hints defer. */
function checkedValue(spec: Spec, name: string, value: string): string {
  const choices = spec.valued[name] ?? null;
  const integer = choices === "coordination" || choices === "digits";
  // `int()` rejects more than 4300 digits, leading zeros included.
  if (integer && (!digits.test(value) || value.length > 4300)) deferNow("integer text");
  if (choices === "coordination") {
    const shown = BigInt(value).toString();
    if (!["0", "1", "2"].includes(shown))
      usageError(spec, `argument ${name}: invalid choice: ${shown}; valid values: 0|1|2`);
    return shown;
  }
  if (Array.isArray(choices) && !choices.includes(value)) deferNow("invalid choice");
  return value;
}

/**
 * Strict `--flag value` / `--flag=value` reader. Abbreviations, `--help`, positionals, unknown
 * flags and values that start with `-` all defer to argparse; only exact flags are read.
 */
export function parseFlags(spec: Spec, argv: readonly string[]): Flags {
  // Python prints an advisory before parsing when it strips credentials from a `--ref` URL.
  if (argv.some((token) => token.includes("://"))) deferNow("a URL can draw an advisory");
  const found = new Map<string, string | true>();
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    if (spec.switches.includes(name) && cut < 0) {
      found.set(name, true);
      continue;
    }
    if (!Object.hasOwn(spec.valued, name)) deferNow("flag needs argparse");
    const value = cut < 0 ? argv[++at] : token.slice(cut + 1);
    // Only a flag that ends the line is certain to be argparse's "expected one argument".
    if (value === undefined) usageError(spec, `argument ${name}: expected one argument`);
    if (value.startsWith("-")) deferNow("flag value needs argparse");
    found.set(name, checkedValue(spec, name, value));
  }
  const missing = spec.required.filter((name) => !found.has(name));
  if (missing.length > 0)
    usageError(spec, `the following arguments are required: ${missing.join(", ")}`);
  return found;
}

/** A string flag value; an absent flag reads as "" like Python's falsy `None`. */
export function text(flags: Flags, name: string): string {
  const value = flags.get(name);
  return typeof value === "string" ? value : "";
}
