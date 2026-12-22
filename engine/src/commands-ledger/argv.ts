import { parseFlagsWith, type Flags, type Rules, type Spec } from "../commands/shared/argv.ts";
import { deferNow } from "../commands/shared/result.ts";
import { pythonRegex } from "../parity/regex.ts";

export type { Flags, Spec };

const printable = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);

/** Printable ASCII only; an empty value defers because argparse hints at it. */
const rules: Rules = {
  token: (token) => {
    if (!printable.test(token)) deferNow("non-ASCII argument");
  },
  value: (value) => value !== "" && printable.test(value),
};

/** Shared strict flag reader; only the missing-required-flags usage error is decided here. */
export const parseFlags = (spec: Spec, argv: readonly string[]): Flags =>
  parseFlagsWith(rules, spec, argv);

/** A string flag value; an absent flag reads as "" like Python's falsy `None`. */
export function text(flags: Flags, name: string): string {
  const value = flags.get(name);
  return typeof value === "string" ? value : "";
}
