import { pyRepr } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../selection/types.ts";
import { usageError as usageText } from "../shared/argv.ts";
import { finish } from "./result.ts";

export const plain = pythonRegex(String.raw`^[\x01-\x1b\x20-\x7f]*\Z`);

export type Spec = {
  command: string;
  valued: readonly string[];
  switches: readonly string[];
  required: readonly string[];
  paths?: readonly string[];
  choices?: Readonly<Record<string, readonly string[]>>;
  verbs?: readonly string[];
  /** Flags that may be given again, the last one winning as argparse's default store does. */
  lastWins?: readonly string[];
  /** Flags that append each value (`action="append"`), preserving order. */
  repeat?: readonly string[];
  /** Mutually exclusive flag groups; a clash reports argparse's error in encounter order. */
  exclusive?: readonly (readonly string[])[];
};
export type Parsed = {
  verb: string | undefined;
  flags: Map<string, string>;
  on: Set<string>;
  repeated: Map<string, string[]>;
};

function usageError(spec: Spec, message: string): never {
  return finish(2, [], usageText(spec.command, "", message));
}

function mayBeClose(word: string, choice: string): boolean {
  const pool = choice.split("");
  const common = word.split("").filter((char) => {
    const at = pool.indexOf(char);
    if (at >= 0) pool.splice(at, 1);
    return at >= 0;
  });
  return (2 * common.length) / (word.length + choice.length) >= 0.6;
}

function checkValue(spec: Spec, name: string, value: string): void {
  if (spec.paths?.includes(name) === true && value.trim() === "") deferNow("blank path");
  const choices = spec.choices?.[name];
  if (choices !== undefined && !choices.includes(value)) deferNow("invalid choice");
}

function settle(spec: Spec, verb: string | undefined, flags: Map<string, string>): void {
  if (verb !== undefined && spec.verbs !== undefined && !spec.verbs.includes(verb)) {
    if (spec.verbs.some((choice) => mayBeClose(verb, choice))) deferNow("verb hint needs argparse");
    usageError(
      spec,
      `argument verb: invalid choice: ${pyRepr(verb)}; valid values: ${spec.verbs.join("|")}`,
    );
  }
  const missing = spec.required.filter((name) =>
    name === "verb" ? verb === undefined : !flags.has(name),
  );
  if (missing.length > 0)
    usageError(spec, `the following arguments are required: ${missing.join(", ")}`);
}

function rejectRepeat(spec: Spec, name: string, seen: boolean): void {
  if (seen && !(spec.lastWins?.includes(name) ?? false) && !(spec.repeat?.includes(name) ?? false))
    deferNow("repeated flag");
}

function checkExclusive(
  spec: Spec,
  name: string,
  flags: ReadonlyMap<string, string>,
  on: ReadonlySet<string>,
): void {
  for (const group of spec.exclusive ?? []) {
    if (!group.includes(name)) continue;
    const other = group.find((flag) => flag !== name && (flags.has(flag) || on.has(flag)));
    if (other !== undefined)
      usageError(spec, `argument ${name}: not allowed with argument ${other}`);
  }
}

export function parseArgs(spec: Spec, argv: readonly string[]): Parsed {
  if (argv.some((token) => !plain.test(token))) deferNow("non-ASCII argument");
  const flags = new Map<string, string>();
  const on = new Set<string>();
  const repeated = new Map<string, string[]>();
  const verbs: string[] = [];
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (!token.startsWith("-")) {
      if (spec.verbs === undefined || verbs.length > 0) deferNow("positional needs argparse");
      verbs.push(token);
      continue;
    }
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    rejectRepeat(spec, name, flags.has(name) || on.has(name));
    if (spec.switches.includes(name) && cut < 0) {
      checkExclusive(spec, name, flags, on);
      on.add(name);
      continue;
    }
    if (!spec.valued.includes(name)) deferNow("flag needs argparse");
    const value = cut < 0 ? argv[++at] : token.slice(cut + 1);
    if (value === undefined || value.startsWith("-") || (cut >= 0 && value === ""))
      deferNow("flag value needs argparse");
    checkValue(spec, name, value);
    checkExclusive(spec, name, flags, on);
    flags.set(name, value);
    if (spec.repeat?.includes(name) === true) {
      const list = repeated.get(name) ?? [];
      list.push(value);
      repeated.set(name, list);
    }
  }
  const verb = verbs[0];
  settle(spec, verb, flags);
  return { verb, flags, on, repeated };
}

// Shared characters bound difflib's matching-block ratio from above. A possible hint or an
// argparse abbreviation is left to Python.
const longFlag = pythonRegex(String.raw`^--[a-z][a-z-]*\Z`);
export function unhintedFlag(spec: Spec, flag: string): boolean {
  if (!longFlag.test(flag)) return false;
  const options = ["-h", "--help", ...spec.valued, ...spec.switches];
  return options.every((option) => {
    if (option.startsWith(flag)) return false;
    const remaining = option.split("");
    let shared = 0;
    for (const char of flag) {
      const index = remaining.indexOf(char);
      if (index >= 0) {
        remaining.splice(index, 1);
        shared++;
      }
    }
    return 10 * shared < 4 * (flag.length + option.length);
  });
}
