// argparse's refusal of one `log` flag value, byte for byte, and `difflib`'s closest match. A choice
// with a close match makes argparse print the path orch.py was started with, so it defers.
import { pyRepr } from "../../core/entry.ts";
import { closestMatch as closestShortChoice } from "../../parity/difflib.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { skillFile } from "../../skill-dir.ts";
import { shellQuote } from "../../supervision/text.ts";
import { helpText } from "../shared/help.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";

export const CATEGORIES = [
  "navigation",
  "automated-checks",
  "coding-standards",
  "agents-md",
  "tool-economy",
  "no-ops",
  "information-access",
  "refusal",
  "unknown",
];
/** `log`'s `choices`, in argparse's order. */
const CHOICES: Readonly<Record<string, readonly string[]>> = {
  "--event": ["select", "complete", "friction", "retro", "revert"],
  "--failure-stage": ["dispatch", "delegate"],
  "--phase": ["start"],
  "--complexity": ["trivial", "standard", "hard", "frontier"],
  "--risk": ["low", "medium", "high"],
  "--surface": ["subagent", "conversation"],
  "--outcome": ["ok", "failed", "quota", "stall", "rework", "incomplete", "blocked-design"],
  "--failure-class": ["quota", "rate-limit", "infra", "refusal", "context-cap", "tool", "unknown"],
  "--role": ["implementer", "reviewer", "orchestrator"],
};
const INTEGERS = new Set(["--findings", "--unflagged"]);
const FREE = new Set(
  (
    "--pr-head --revert-sha --claim --defer-rows --provider --model --effort --service-tier " +
    "--reviewer --run-id --repo --ref --rubric --requested --effective --category --severity " +
    "--note --component --issue --ledger --catalog --now"
  ).split(" "),
);
const SWITCHES = new Set("--ui --provisional --unlinked --handback --if-due --full".split(" "));
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]+\Z`);
/** Text Python's `int()` takes; the ASCII whitespace it strips is the space alone here. */
const INT = pythonRegex(String.raw`^ *[+-]?[0-9](?:_?[0-9])* *\Z`);

export function closestMatch(
  word: string,
  choices: readonly string[],
  cutoff = 0.6,
  requireUnique = false,
): string | undefined {
  // Preserve the log parser's boundary for long inputs.
  if (word.length >= 200) deferNow("value too long to match");
  return closestShortChoice(word, choices, cutoff, requireUnique);
}

type Pair = [string, string];

/** The argv as argparse would consume it, or undefined for anything it might treat specially. */
function pairs(argv: readonly string[]): Pair[] | undefined {
  const found = new Map<string, string>();
  const invalidSurface = argv.some(
    (token, at) => token === "--surface=cli" || (token === "--surface" && argv[at + 1] === "cli"),
  );
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    if (!PRINTABLE.test(token) || found.has(name)) return undefined;
    if (SWITCHES.has(name) && cut < 0) {
      found.set(name, "");
      continue;
    }
    if (
      !FREE.has(name) &&
      !(name === "--repo-dir" && invalidSurface) &&
      !INTEGERS.has(name) &&
      !Object.hasOwn(CHOICES, name)
    )
      return undefined;
    const value = cut < 0 ? argv[++at] : token.slice(cut + 1);
    if (value === undefined || value.startsWith("-") || !PRINTABLE.test(value)) return undefined;
    found.set(name, value);
  }
  // argparse refuses the pair as soon as it reads the second one.
  return found.has("--issue") && found.has("--unlinked") ? undefined : [...found];
}

/** What argparse says about the first value it rejects, if the port can say the same. */
function problemOf([name, value]: Pair): string | undefined {
  if (INTEGERS.has(name))
    return INT.test(value) ? undefined : `invalid int value: ${pyRepr(value)}`;
  const choices = CHOICES[name];
  if (choices === undefined || choices.includes(value)) return undefined;
  if (closestMatch(value, choices) !== undefined)
    deferNow("argparse suggests a command with the script path");
  return `invalid choice: ${pyRepr(value)}; valid values: ${choices.join("|")}`;
}

export function argparseRefusal(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): CommandResult | undefined {
  const unknown = argv.at(-1) === "--nope";
  const parsed = pairs(unknown ? argv.slice(0, -1) : argv);
  if (parsed === undefined) return undefined;
  for (const pair of parsed) {
    const problem = problemOf(pair);
    if (problem === undefined) continue;
    if (parsed.some(([name]) => name === "--repo-dir") && pair[0] !== "--surface") return undefined;
    const usage = helpText("log", ["--help"], env)?.split("\n", 1)[0];
    if (usage === undefined) return undefined;
    return handled(2, [], `${usage}\norch.py log: error: argument ${pair[0]}: ${problem}\n`);
  }
  if (unknown && helpText("log", ["--help"], env) !== undefined) {
    const command = ["python3", skillFile("scripts/orch.py"), "log", "--help"]
      .map(shellQuote)
      .join(" ");
    return handled(
      2,
      [],
      `usage: orch.py [-h] <command> ...\norch.py: error: unrecognized arguments: --nope\nsee ${command} for supported flags\n`,
    );
  }
  return undefined;
}
