import { isAscii } from "../../commands-dispatch/pycompat.ts";
import { trimNoBom as pyStrip } from "../../plan-catalog/queries.ts";
export { isAscii, pyStrip };
import { pythonRegex } from "../../parity/regex.ts";
import { stripUrlCredentials } from "../../plan-catalog/ref-credentials.ts";
import { helpText } from "../shared/help.ts";
import { deferNow, finish, handled } from "../shared/result.ts";
import { shellWords } from "../shared/shell-words.ts";
import type { FailureEnv } from "./failure-args.ts";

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

function optionName(name: string): string | undefined {
  if (name.startsWith("-h")) return "--help";
  if (OPTIONS.includes(name)) return name;
  if (!name.startsWith("--") || name === "--") return "";
  const matches = OPTIONS.filter((flag) => flag.startsWith(name));
  return matches.length > 1 ? undefined : (matches[0] ?? "");
}

const URL_AUTHORITY = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9+.-]*://([^/?#]*)`);
const URL_DELIMITERS = pythonRegex("[/?#@:]");
const NETLOC_IGNORED = pythonRegex("[@:#?]", "g");
const URL_REMOVED = pythonRegex("[\t\r\n]", "g");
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

function sanitizeRef(value: string): string {
  const authority = (URL_AUTHORITY.exec(pyStrip(value))?.[1] ?? "").replace(URL_REMOVED, "");
  if (!isAscii(authority)) {
    const netloc = authority.replace(NETLOC_IGNORED, "");
    const normalized = netloc.normalize("NFKC");
    if (normalized !== netloc && URL_DELIMITERS.test(normalized)) throw new RangeError();
  }
  return stripUrlCredentials(value);
}

function validateRefs(words: readonly string[]): string[] | undefined {
  const safe = [...words];
  for (let at = 0; at < words.length; at += 1) {
    const word = safe[at] ?? "";
    if (word === "--") break;
    if (!word.startsWith("--r")) continue;
    const cut = word.indexOf("=");
    const flag = cut < 0 ? word : word.slice(0, cut);
    if (flag !== "--ref") {
      if (OPTIONS.includes(flag)) continue;
      if (!"--ref".startsWith(flag) && !flag.startsWith("--ref")) continue;
    }
    const value = cut < 0 ? safe[at + 1] : word.slice(cut + 1);
    if (value === undefined || (cut < 0 && value.startsWith("-"))) continue;
    try {
      const cleaned = sanitizeRef(value);
      if (cut < 0) safe[at + 1] = cleaned;
      else safe[at] = flag + "=" + cleaned;
    } catch {
      return undefined;
    }
  }
  return safe;
}

function checkPath(name: string, value: string): void {
  if (PATHS.includes(name) && pyStrip(value) === "") {
    finish(
      handled(1, [
        `error: ${name} requires a non-empty path`,
        "action: rerun failure with --select set to the arguments of the original select call",
      ]),
    );
  }
}

function validValue(name: string, value: string): boolean {
  checkPath(name, value);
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
    checkPath("--paths", path);
    end += 1;
    path = words[end];
  }
  return end - 1;
}

function validSwitch(
  name: string,
  word: string,
  attached: boolean,
  env: FailureEnv["env"],
): boolean {
  // Argparse treats a short help cluster (like -hx) as help, even if its tail contains '='.
  if (attached && (!word.startsWith("-h") || word.startsWith("-h="))) return false;
  if (name === "--help") {
    const text = helpText("select", ["--help"], env);
    if (text === undefined) deferNow("--select help output needs Python for this environment");
    finish({
      status: "handled",
      exitCode: 1,
      stdout:
        text +
        `error: ${INVALID_SELECT}\naction: rerun failure with --select set to the arguments of the original select call\n`,
      stderr: "",
    });
  }
  return true;
}

function validSelection(words: readonly string[], env: FailureEnv["env"]): boolean {
  let available = false;
  let extras = false;
  for (let at = 0; at < words.length; at += 1) {
    const word = words[at] ?? "";
    const cut = word.indexOf("=");
    const flag = cut < 0 ? word : word.slice(0, cut);
    const name = optionName(flag);
    if (name === undefined) return false;
    if (name === "") {
      // Argparse validates later options before reporting unrecognized arguments.
      if (word === "--") return false;
      extras = true;
      continue;
    }
    if (SWITCHES.includes(name)) {
      if (!validSwitch(name, word, cut >= 0, env)) return false;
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
export function originalSelect(raw: string, env: FailureEnv["env"]): string[] | string {
  const words = shellWords(raw);
  if (typeof words === "string") return "--select: " + words;
  const head = words.findIndex((word) => word.startsWith("-"));
  const select = words.indexOf("select");
  const args = select >= 0 && (head < 0 || select < head) ? words.slice(select + 1) : words;
  // Argparse sanitizes its own copy. The retry prints the original arguments.
  const safe = validateRefs(args);
  return safe !== undefined && validSelection(safe, env) ? args : INVALID_SELECT;
}
