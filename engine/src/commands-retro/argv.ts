import {
  parseArgsWith,
  type Args,
  type ArgsSpec,
  type Flags,
  type Rules,
  type Spec,
} from "../commands/shared/argv.ts";
import { deferNow } from "../commands/shared/result.ts";
import { pythonRegex } from "../parity/regex.ts";

export type { Args, ArgsSpec, Flags, Spec };
export { usageBeforeConfig } from "../commands/shared/usage-order.ts";

const word = pythonRegex(String.raw`^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?\Z`);
const printable = pythonRegex(String.raw`^[\x20-\x7e]+\Z`);

/** Long flags of printable ASCII; values are unpadded, so non-ASCII or padded text defers. */
const rules: Rules = {
  token: (token) => {
    if (!token.startsWith("--") || !printable.test(token)) deferNow("argument needs argparse");
  },
  value: (value) => word.test(value),
};

/** Shared strict args reader (`repeat` and `positionals`), with an opt-in value rule. */
export const parseArgs = (spec: ArgsSpec, argv: readonly string[], admit?: Rules["value"]): Args =>
  parseArgsWith(
    admit === undefined
      ? rules
      : {
          token: (token) => rules.token(token.split("=", 1)[0] ?? ""),
          value: (value, name) => rules.value(value, name) || admit(value, name),
        },
    spec,
    argv,
  );

/** Shared strict flag reader, with an opt-in value rule for commands that read UTF-8 paths. */
export const parseFlags = (spec: Spec, argv: readonly string[], admit?: Rules["value"]): Flags =>
  parseArgs(spec, argv, admit).flags;

/** Admit a literal repo spelling for callers that compute its key separately. */
export const literalRepo = (value: string, name: string): boolean =>
  name === "--repo" && value.isWellFormed() && !value.includes("\0");

/** A string flag value, or undefined when the flag is absent (Python `None`). */
export function flagText(flags: Flags, name: string): string | undefined {
  const found = flags.get(name);
  return typeof found === "string" ? found : undefined;
}
