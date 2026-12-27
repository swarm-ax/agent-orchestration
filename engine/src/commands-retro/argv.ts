import { parseFlagsWith, type Flags, type Rules, type Spec } from "../commands/shared/argv.ts";
import { deferNow } from "../commands/shared/result.ts";
import { pythonRegex } from "../parity/regex.ts";

export type { Flags, Spec };

const word = pythonRegex(String.raw`^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?\Z`);
const printable = pythonRegex(String.raw`^[\x20-\x7e]+\Z`);

/** Long flags of printable ASCII; values are unpadded, so non-ASCII or padded text defers. */
const rules: Rules = {
  token: (token) => {
    if (!token.startsWith("--") || !printable.test(token)) deferNow("argument needs argparse");
  },
  value: (value) => word.test(value),
};

/** Shared strict flag reader, with an opt-in value rule for commands that read UTF-8 paths. */
export const parseFlags = (spec: Spec, argv: readonly string[], admit?: Rules["value"]): Flags =>
  parseFlagsWith(
    admit === undefined
      ? rules
      : {
          token: (token) => rules.token(token.split("=", 1)[0] ?? ""),
          value: (value, name) => rules.value(value, name) || admit(value, name),
        },
    spec,
    argv,
  );

/** A string flag value, or undefined when the flag is absent (Python `None`). */
export function flagText(flags: Flags, name: string): string | undefined {
  const found = flags.get(name);
  return typeof found === "string" ? found : undefined;
}
