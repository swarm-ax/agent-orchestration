import { pyStrip } from "../commands-dispatch/pycompat.ts";
import { parseFlagsWith, type Flags, type Rules, type Spec } from "../commands/shared/argv.ts";
import { deferNow } from "../commands/shared/result.ts";
import { pythonRegex } from "../parity/regex.ts";

export { pyStrip };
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
export const parseFlags = (spec: Spec, argv: readonly string[], extra?: Rules["value"]): Flags =>
  parseFlagsWith(
    extra === undefined
      ? rules
      : {
          token: rules.token,
          value: (value, name) => rules.value(value, name) && extra(value, name),
        },
    spec,
    argv,
  );

/** A string flag value; an absent flag reads as "" like Python's falsy `None`. */
export function text(flags: Flags, name: string): string {
  const value = flags.get(name);
  return typeof value === "string" ? value : "";
}

/** A ref `_clean_ref` returns unchanged: no path prefix, no stripped or replaced characters. */
export const plainRef = pythonRegex(
  String.raw`^[A-Za-z0-9._#:](?:[A-Za-z0-9._#:-]{0,62}[A-Za-z0-9._#:])?\Z`,
);
const digits = pythonRegex(String.raw`^[0-9]+\Z`);
export const boundedCount = (value: string): boolean =>
  digits.test(value) && Number(value) <= 2 ** 31 - 1;
