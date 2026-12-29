import { isAscii } from "../../commands-dispatch/pycompat.ts";
import { trimNoBom as pyStrip } from "../../plan-catalog/queries.ts";
export { isAscii, pyStrip };
import { pythonRegex } from "../../parity/regex.ts";
import { stripUrlCredentials } from "../../plan-catalog/ref-credentials.ts";
import { deferNow } from "../shared/result.ts";
import { shellWords } from "../shared/shell-words.ts";

const INVALID_SELECT = "--select must hold the original select arguments, including --available";

// The select parser's option grammar. Failure validates the original command without
// running selection, looking up offers, or writing a new selection receipt.
const SWITCHES = ["--help", "--full", "--ui", "--fail-on-low", "--final-review"];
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

function optionName(name: string): string {
  if (name.startsWith("-h")) return "--help";
  if (OPTIONS.includes(name)) return name;
  if (!name.startsWith("--") || name === "--") return "";
  const matches = OPTIONS.filter((flag) => flag.startsWith(name));
  return matches.length === 1 ? (matches[0] ?? "") : "";
}

const URL_AUTHORITY = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9+.-]*://([^/?#]*)`);
const NEGATIVE = pythonRegex("^-(?:\\d+|\\d*\\.\\d+)\\Z");
const INTEGER = pythonRegex("^[+-]?\\d(?:_?\\d)*\\Z");
const DECIMAL = pythonRegex("\\d", "g");
const DIGIT = pythonRegex("\\d");
const INT_INVALID_SPACE = pythonRegex("[\x1c-\x1f]");
const SIGN = pythonRegex("^[+-]");

function canTakeValue(word: string | undefined): word is string {
  if (word === undefined) return false;
  if (!word.startsWith("-") || word === "-" || NEGATIVE.test(word)) return true;
  const flag = word.split("=", 1)[0] ?? "";
  return (
    !word.startsWith("-h") &&
    word.includes(" ") &&
    !(flag.startsWith("--") && OPTIONS.some((option) => option.startsWith(flag)))
  );
}

// Unicode Nd characters come in ordered groups of ten, including adjacent digit sets.
function decimalDigit(digit: string): string {
  const code = digit.codePointAt(0) ?? 0;
  let start = code;
  while (DIGIT.test(String.fromCodePoint(start - 1))) start -= 1;
  return String((code - start) % 10);
}

function validRefUrl(value: string): boolean {
  const authority = URL_AUTHORITY.exec(pyStrip(value))?.[1] ?? "";
  if (!isAscii(authority)) deferNow("--select --ref URL authority needs Python");
  let cleaned: string;
  try {
    cleaned = stripUrlCredentials(value);
  } catch {
    return false;
  }
  if (cleaned !== value) deferNow("--select --ref URL sanitization needs Python");
  return true;
}

function validValue(name: string, value: string): boolean {
  if (name === "--ref" && value.includes("://")) return validRefUrl(value);
  if (PATHS.includes(name) && pyStrip(value) === "") deferNow("blank --select path needs Python");
  const choices = CHOICES.get(name);
  if (choices !== undefined) return choices.includes(value);
  if (name !== "--coordination") return true;
  const trimmed = pyStrip(value);
  if (!INTEGER.test(trimmed) || INT_INVALID_SPACE.test(value)) return false;
  const digits = trimmed.replaceAll("_", "").replace(DECIMAL, decimalDigit);
  if (digits.replace(SIGN, "").length > 4300) return false;
  const score = Number(digits);
  return score === 0 || score === 1 || score === 2;
}

function lastPathIndex(words: readonly string[], at: number): number {
  let end = at + 1;
  let path = words[end];
  while (canTakeValue(path)) {
    validValue("--paths", path);
    end += 1;
    path = words[end];
  }
  return end - 1;
}

function validSwitch(name: string, word: string, attached: boolean): boolean {
  // Argparse treats a short help cluster (like -hx) as help, even if its tail contains '='.
  if (attached && (!word.startsWith("-h") || word.startsWith("-h="))) return false;
  if (name === "--help") deferNow("--select help needs Python");
  return true;
}

function validSelection(words: readonly string[]): boolean {
  let available = false;
  let extras = false;
  for (let at = 0; at < words.length; at += 1) {
    const word = words[at] ?? "";
    const cut = word.indexOf("=");
    const name = optionName(cut < 0 ? word : word.slice(0, cut));
    if (name === "") {
      // Argparse validates later options before reporting unrecognized arguments.
      if (word === "--") return false;
      extras = true;
      continue;
    }
    if (SWITCHES.includes(name)) {
      if (!validSwitch(name, word, cut >= 0)) return false;
      continue;
    }
    const next = words[at + 1];
    const value = cut >= 0 ? word.slice(cut + 1) : canTakeValue(next) ? next : undefined;
    if (value === undefined || !validValue(name, value)) return false;
    if (cut < 0) at += 1;
    if (name === "--paths" && cut < 0) at = lastPathIndex(words, at);
    if (name === "--available" || name === "--override" || name === "--reason") available = true;
  }
  return available && !extras;
}

/** Returns the preserved arguments or the error Python prints before taking the refusal lock. */
export function originalSelect(raw: string): string[] | string {
  const words = shellWords(raw);
  if (typeof words === "string") return "--select: " + words;
  const head = words.findIndex((word) => word.startsWith("-"));
  const select = words.indexOf("select");
  const args = select >= 0 && (head < 0 || select < head) ? words.slice(select + 1) : words;
  return validSelection(args) ? args : INVALID_SELECT;
}
