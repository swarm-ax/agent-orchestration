import type { PyJson } from "../commands/landing/forge/py-json.ts";
import { isCommitSha } from "../commands/review/refs.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow, finish, handled } from "./types.ts";

const digits = pythonRegex("^[0-9]+$");
// Printable ASCII without user, query, fragment or an address in brackets.
const bareUrl = pythonRegex(String.raw`^[!-~]*\Z`);
const urlPart = pythonRegex(String.raw`[@?#\[\]]`);

/** String choices defer on a bad value argparse may answer with a hint; "coordination" is 0|1|2, "digits" an int. */
type Choices = readonly string[] | "coordination" | "digits" | null;

export type Spec = {
  command: string;
  usage: string;
  valued: Readonly<Record<string, Choices>>;
  switches: readonly string[];
  required: readonly string[];
  /** Only exact options and valid values are admitted. Python owns all parse errors. */
  strict?: true;
  /** In argparse declaration order, including competing spellings we leave to Python. */
  prefixes?: readonly string[];
};

export type Flags = ReadonlyMap<string, string | true>;

/** The argparse error exit: usage and message on stderr, status 2. */
export function usageError(spec: Spec, message: string): never {
  if (spec.strict === true) deferNow("flag needs argparse");
  return finish(handled(2, [], `${spec.usage}\norch.py ${spec.command}: error: ${message}\n`));
}

const printable = pythonRegex("[!-~]");
const plainWord = pythonRegex(String.raw`^[A-Za-z0-9_. -]*\Z`);

/**
 * `difflib` hints at a choice from a similarity of 0.6 (`get_close_matches`); the shared letters
 * bound that similarity from above, so below it there is no hint to model.
 */
function mayHint(value: string, choices: readonly string[]): boolean {
  return choices.some((choice) => {
    const left = choice.split("");
    let shared = 0;
    for (const letter of value) {
      const at = left.indexOf(letter);
      if (at < 0) continue;
      left.splice(at, 1);
      shared += 1;
    }
    return 20 * shared >= 6 * (value.length + choice.length);
  });
}

/** What argparse's `type` and `choices` make of one value; its "did you mean" hints defer. */
function checkedValue(spec: Spec, name: string, value: string): string {
  const choices = spec.valued[name] ?? null;
  const integer = choices === "coordination" || choices === "digits";
  // `int()` rejects more than 4300 digits, leading zeros included.
  if (integer && (!digits.test(value) || value.length > 4300)) deferNow("integer text");
  if (choices === "coordination") {
    const shown = BigInt(value).toString();
    if (!["0", "1", "2"].includes(shown))
      usageError(spec, `argument ${name}: invalid choice: ${shown}; valid values: 0|1|2`);
    return shown;
  }
  if (Array.isArray(choices) && !choices.includes(value)) {
    // `repr` of anything but plain ASCII is not modelled.
    if (!plainWord.test(value) || mayHint(value, choices)) deferNow("invalid choice");
    usageError(
      spec,
      `argument ${name}: invalid choice: '${value}'; valid values: ${choices.join("|")}`,
    );
  }
  return value;
}

function optionName(spec: Spec, token: string, cut: number): string {
  const name = cut < 0 ? token : token.slice(0, cut);
  if (spec.strict === true || !spec.prefixes || !name.startsWith("--") || name.length < 3)
    return name;
  const matches = spec.prefixes.filter((flag) => flag.startsWith(name));
  if (matches.length > 1)
    usageError(spec, `ambiguous option: ${token} could match ${matches.join(", ")}`);
  return matches[0] ?? name;
}

function flagValue(spec: Spec, name: string, value: string | undefined, attached: boolean): string {
  const range = spec.command === "select" && (name === "--base" || name === "--head");
  if (value === undefined || (range && !attached && value.startsWith("--") && !value.includes(" ")))
    usageError(spec, `argument ${name}: expected one argument`);
  if (value.startsWith("-") && !(range && (attached || value === "-")))
    deferNow("flag value needs argparse");
  if (name === "--repo-dir" && !printable.test(value)) deferNow("an empty path needs Python");
  return checkedValue(spec, name, value);
}

export function parseFlags(
  spec: Spec,
  argv: readonly string[],
  append?: ReadonlyMap<string, string[]>,
): Flags {
  // Python prints an advisory before parsing when it strips credentials, a query or a fragment from
  // a `--ref` URL. Plain select URLs need no such advisory.
  const urls = argv.filter((token) => token.includes("://"));
  if (
    urls.some((token) => spec.command !== "select" || !bareUrl.test(token) || urlPart.test(token))
  )
    deferNow("a URL can draw an advisory");
  const found = new Map<string, string | true>();
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    const cut = token.indexOf("=");
    const name = optionName(spec, token, cut);
    if (spec.switches.includes(name)) {
      if (cut >= 0) {
        const explicit = token.slice(cut + 1);
        if (name !== "--final-review" || !plainWord.test(explicit)) deferNow("flag needs argparse");
        usageError(spec, `argument ${name}: ignored explicit argument '${explicit}'`);
      }
      found.set(name, true);
      continue;
    }
    if (!Object.hasOwn(spec.valued, name)) deferNow("flag needs argparse");
    const value = cut < 0 ? argv[++at] : token.slice(cut + 1);
    const checked = flagValue(spec, name, value, cut >= 0);
    append?.get(name)?.push(checked);
    found.set(name, checked);
  }
  const missing = spec.required.filter((name) => !found.has(name));
  if (missing.length > 0)
    usageError(spec, `the following arguments are required: ${missing.join(", ")}`);
  return found;
}

/** A string flag value; an absent flag reads as "" like Python's falsy `None`. */
export function text(flags: Flags, name: string): string {
  const value = flags.get(name);
  return typeof value === "string" ? value : "";
}

export type ReviewRange = {
  base: string;
  head: string;
  final: boolean;
  reservation?: Map<string, PyJson>;
  /** The correction author scan observed a distinct foreign scope row. */
  scopeShadowed?: true;
  families?: string[];
  usable?: string[];
};

export function reviewRangeFlags(flags: Flags): ReviewRange | undefined {
  const base = text(flags, "--base");
  const head = text(flags, "--head");
  const final = flags.has("--final-review");
  if (!base && !head && !final) return undefined;
  const from = !final && !flags.has("--base") ? "HEAD" : base;
  const to = !final && !flags.has("--head") ? "HEAD" : head;
  if (
    ((final || from !== "HEAD") && !isCommitSha(from.toLowerCase())) ||
    (to !== "HEAD" && !isCommitSha(to.toLowerCase())) ||
    !text(flags, "--ref") ||
    !text(flags, "--implementer") ||
    !["", "reviewer"].includes(text(flags, "--role")) ||
    ["--surface-rule", "--prefer-family"].some((name) => flags.has(name))
  )
    return deferNow("select review target needs Python");
  return { base: from, head: to, final };
}
