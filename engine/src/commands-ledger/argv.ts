import { pythonRegex } from "../parity/regex.ts";
import { deferNow, finish, handled } from "./types.ts";

export type Spec = {
  command: string;
  /** Flags that take one value, with their argparse choices (null: free text). */
  valued: Readonly<Record<string, readonly string[] | null>>;
  switches: readonly string[];
  required: readonly string[];
};

export type Flags = ReadonlyMap<string, string | true>;

const printable = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);

/**
 * Strict `--flag value` / `--flag=value` reader. Everything argparse treats specially defers:
 * non-printable or non-ASCII text, abbreviations, `--help`, positionals, unknown or repeated
 * flags, and values that are empty, start with `-` or fall outside the choices (argparse adds a
 * "did you mean" hint). Only the missing-required-flags usage error is decided here.
 */
export function parseFlags(spec: Spec, argv: readonly string[]): Flags {
  const found = new Map<string, string | true>();
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (!printable.test(token)) deferNow("non-ASCII argument");
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    if (found.has(name)) deferNow("repeated flag");
    if (spec.switches.includes(name) && cut < 0) {
      found.set(name, true);
      continue;
    }
    if (!Object.hasOwn(spec.valued, name)) deferNow("flag needs argparse");
    const value = cut < 0 ? argv[++at] : token.slice(cut + 1);
    if (value === undefined || value === "" || value.startsWith("-") || !printable.test(value))
      deferNow("flag value needs argparse");
    const choices = spec.valued[name] ?? null;
    if (choices !== null && !choices.includes(value)) deferNow("invalid choice");
    found.set(name, value);
  }
  const missing = spec.required.filter((name) => !found.has(name));
  if (missing.length > 0) {
    const usage = `usage: orch.py ${spec.command} [options]`;
    const problem = `the following arguments are required: ${missing.join(", ")}`;
    finish(handled(2, [], `${usage}\norch.py ${spec.command}: error: ${problem}\n`));
  }
  return found;
}

/** A string flag value; an absent flag reads as "" like Python's falsy `None`. */
export function text(flags: Flags, name: string): string {
  const value = flags.get(name);
  return typeof value === "string" ? value : "";
}
