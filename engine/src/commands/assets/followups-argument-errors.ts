import { pyRepr } from "../../core/policy-text.ts";
import { strip } from "../../core/yaml.ts";
import { skillFile } from "../../skill-dir.ts";
import { shellQuote } from "../../supervision/text.ts";
import { closestMatch } from "../ledger/log-refusals.ts";
import { usageError } from "../shared/argv.ts";
import { finish, handled } from "../shared/result.ts";

export const VALID_KINDS = ["ui-review", "preferred-review", "resume"];
const commandExample = (args: readonly string[]) =>
  `python3 ${[skillFile("scripts/orch.py"), ...args].map(shellQuote).join(" ")}`;

export function invalidArgument(message: string): never {
  finish(handled(2, [], usageError("followups", "", message)));
}

export function invalidExplicitArgument(flag: string, value: string): never {
  invalidArgument(`argument ${flag}: ignored explicit argument ${pyRepr(value)}`);
}

export function invalidKind(
  val: string,
  validate?: (match: string) => string[] | undefined,
): never {
  const problem = `argument --kind: invalid choice: ${pyRepr(val)}; valid values: ${VALID_KINDS.join("|")}`;
  if (validate === undefined) invalidArgument(problem);
  // Count each astral code point as one character when matching these ASCII choices.
  const word = Array.from(val, (char) => (char.length === 1 ? char : "\0")).join("");
  // Even the longest choice cannot reach difflib's 0.6 threshold beyond 37 code points.
  const match = word.length <= 37 ? closestMatch(word, VALID_KINDS, 0.6, true) : undefined;
  if (match === undefined) invalidArgument(problem);
  const corrected = validate(match);
  const example = corrected ? `\ncorrected example: ${commandExample(corrected)}` : "";
  invalidArgument(`${problem}; did you mean ${pyRepr(match)}?${example}`);
}

export function validatePathValue(flag: string, val: string): void {
  if (["--assets", "--catalog", "--ledger"].includes(flag) && strip(val) === "")
    finish(
      handled(1, [
        `error: ${flag} requires a non-empty path`,
        `error: 1 problem(s); action: supply a non-empty path to ${flag}; see ${commandExample(["followups", "--help"])}`,
      ]),
    );
}
