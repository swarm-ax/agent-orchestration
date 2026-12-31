import { closestMatch } from "../commands/ledger/log-refusals.ts";
import { usageError } from "../commands/shared/argv.ts";
import { DISPATCH_CHECK_SPEC } from "../commands/shared/namespace-specs.ts";
import { pyRepr } from "../core/policy-text.ts";
import { skillFile } from "../skill-dir.ts";
import { shellQuote } from "./pycompat.ts";
import { finalFlags } from "./verdict-final.ts";

const command = DISPATCH_CHECK_SPEC.command;
const hidden = [...finalFlags, "--final-review", "--repo-name", "--idempotency-key"];
const visible = [
  "-h",
  "--help",
  ...DISPATCH_CHECK_SPEC.actions.flatMap((action) => action.flags),
].filter((name) => !hidden.includes(name));

export const advisoryLine = "advisory: removed URL credentials or forge query/fragment from --ref";
export const usage = (problem: string): string =>
  usageError(command, DISPATCH_CHECK_SPEC.usageTail, problem);
/** `lead` holds the words typed before the command, which Python repeats in corrected examples. */
export const example = (argv: readonly string[], lead: readonly string[] = []): string =>
  ["python3", skillFile("scripts/orch.py"), ...lead, command, ...argv].map(shellQuote).join(" ");

function closest(
  value: string,
  candidates: readonly string[],
  cutoff: number,
  unique: boolean,
): string | undefined {
  // All candidates are ASCII. Count astral input as single characters, as difflib does.
  const word = Array.from(value, (char) => (char.length === 1 ? char : "\0")).join("");
  const longest = Math.max(...candidates.map((candidate) => candidate.length));
  // Outside this bound no candidate can reach the threshold, including autojunk inputs.
  if (cutoff * (word.length + longest) > 2 * longest) return undefined;
  return closestMatch(word, candidates, cutoff, unique);
}

export function hints(tokens: readonly string[]): string {
  const messages = new Set<string>();
  for (const token of tokens) {
    const name = token.split("=")[0] ?? "";
    if (!name.startsWith("--") || name === "--") continue;
    const match = closest(name, visible, 0.8, false);
    messages.add(
      match === undefined
        ? `see ${example(["--help"])} for supported flags`
        : `unknown flag ${pyRepr(name)}; did you mean ${pyRepr(match)}?`,
    );
  }
  return [...messages].map((message) => "\n" + message).join("");
}

export function argumentChoice(
  name: string,
  value: string,
  choices: readonly string[],
  validate: boolean,
): { message: string; replacement: string | undefined } {
  const message = `argument ${name}: invalid choice: ${pyRepr(value)}; valid values: ${choices.join("|")}`;
  const replacement = validate ? undefined : closest(value, choices, 0.6, true);
  return {
    message:
      replacement === undefined ? message : message + `; did you mean ${pyRepr(replacement)}?`,
    replacement,
  };
}
