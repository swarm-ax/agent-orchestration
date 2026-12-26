import { pyStrip } from "../../commands-dispatch/pycompat.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";

const INVALID_SELECT = "--select must hold the original select arguments, including --available";
const SHELL_SPACE = " \t\r\n";

// The select parser's option grammar. Failure validates the original command without
// running selection, looking up offers, or writing a new selection receipt.
const SWITCHES = ["--full", "--ui", "--fail-on-low", "--final-review"];
const CHOICES = new Map<string, readonly string[]>([
  ["--role", ["implementer", "reviewer", "orchestrator"]],
  ["--complexity", ["trivial", "standard", "hard", "frontier"]],
  ["--risk", ["low", "medium", "high"]],
  ["--phase", ["plan", "review", "supervise"]],
  ["--fallback", ["proceed", "defer", "ask"]],
  ["--below-tier", ["stage", "wait", "proceed"]],
  [
    "--surface-rule",
    [
      "owner-steers",
      "other-repo",
      "stacked",
      "phases",
      "children",
      "hours",
      "bounded-work",
      "harness",
    ],
  ],
]);
const PATHS = [
  "--assets",
  "--catalog",
  "--repo-dir",
  "--plan",
  "--plans-dir",
  "--ledger",
  "--paths",
];
const OPTIONS = [
  "--help",
  ...SWITCHES,
  ...CHOICES.keys(),
  ...PATHS,
  "--now",
  "--base",
  "--head",
  "--run-id",
  "--rubric",
  "--repo",
  "--coordination",
  "--available",
  "--override",
  "--reason",
  "--prefer-family",
  "--ref",
  "--implementer",
  "--current",
  "--exclude-provider",
  "--idempotency-key",
];

function shellWords(text: string): string[] | string {
  const words: string[] = [];
  let word = "";
  let quote = "";
  let started = false;
  for (let at = 0; at < text.length; at += 1) {
    const c = text[at] ?? "";
    if (quote === "" && SHELL_SPACE.includes(c)) {
      if (started) words.push(word);
      word = "";
      started = false;
      continue;
    }
    started = true;
    if (c === quote) quote = "";
    else if (quote === "" && (c === "'" || c === '"')) quote = c;
    else if (c === "\\" && quote !== "'") {
      const next = text[++at];
      if (next === undefined) return "--select: No escaped character";
      // shlex preserves backslashes inside double quotes except before a quote or backslash.
      word += quote === '"' && next !== '"' && next !== "\\" ? "\\" + next : next;
    } else word += c;
  }
  if (quote !== "") return "--select: No closing quotation";
  if (started) words.push(word);
  return words;
}

function optionName(name: string): string {
  if (name === "-h") return "--help";
  if (OPTIONS.includes(name)) return name;
  if (!name.startsWith("--") || name === "--") return "";
  const matches = OPTIONS.filter((flag) => flag.startsWith(name));
  return matches.length === 1 ? (matches[0] ?? "") : "";
}

const NEGATIVE = pythonRegex("^-(?:\\d+|\\d*\\.\\d+)\\Z");
const INTEGER = pythonRegex("^[+-]?[0-9](?:_?[0-9])*\\Z");
const DECIMAL_DIGIT = pythonRegex("\\d");
const ASCII_DIGIT = pythonRegex("[0-9]", "g");
const SIGN = pythonRegex("^[+-]");

function canTakeValue(word: string | undefined): word is string {
  if (word === undefined) return false;
  if (!word.startsWith("-") || word === "-" || NEGATIVE.test(word)) return true;
  return word.includes(" ") && optionName(word.split("=", 1)[0] ?? "") === "";
}

function validValue(name: string, value: string): boolean {
  if (PATHS.includes(name) && pyStrip(value) === "") deferNow("blank --select path needs Python");
  const choices = CHOICES.get(name);
  if (choices !== undefined) return choices.includes(value);
  if (name !== "--coordination") return true;
  const trimmed = pyStrip(value);
  if (DECIMAL_DIGIT.test(trimmed.replaceAll(ASCII_DIGIT, "")))
    deferNow("Unicode --select coordination needs Python");
  if (!INTEGER.test(trimmed)) return false;
  const digits = trimmed.replaceAll("_", "");
  if (digits.replace(SIGN, "").length > 4300) return false;
  const score = Number(digits);
  return score === 0 || score === 1 || score === 2;
}

function validSelection(words: readonly string[]): boolean {
  let available = false;
  for (let at = 0; at < words.length; at += 1) {
    const word = words[at] ?? "";
    const cut = word.indexOf("=");
    const name = optionName(cut < 0 ? word : word.slice(0, cut));
    if (name === "") return false;
    if (name === "--help" || SWITCHES.includes(name)) {
      if (cut >= 0) return false;
      if (name === "--help") deferNow("--select help needs Python");
      continue;
    }
    const next = words[at + 1];
    const value = cut >= 0 ? word.slice(cut + 1) : canTakeValue(next) ? next : undefined;
    if (value === undefined || !validValue(name, value)) return false;
    if (cut < 0) at += 1;
    if (name === "--paths" && cut < 0) {
      let path = words[at + 1];
      while (canTakeValue(path)) {
        validValue(name, path);
        at += 1;
        path = words[at + 1];
      }
    }
    if (name === "--available" || name === "--override" || name === "--reason") available = true;
  }
  return available;
}

/** Returns the preserved arguments or the error Python prints before taking the refusal lock. */
export function originalSelect(raw: string): string[] | string {
  const words = shellWords(raw);
  if (typeof words === "string") return words;
  const head = words.findIndex((word) => word.startsWith("-"));
  const select = words.indexOf("select");
  const args = select >= 0 && (head < 0 || select < head) ? words.slice(select + 1) : words;
  // argparse can print help even after an unknown positional or option.
  if (args.some((word) => optionName(word) === "--help")) deferNow("--select help needs Python");
  return validSelection(args) ? args : INVALID_SELECT;
}
