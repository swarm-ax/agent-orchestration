import { pyRepr } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, finish, handled } from "./result.ts";

export type Spec = {
  command: string;
  usageTail?: string;
  valued: Readonly<Record<string, readonly string[] | null>>;
  switches: readonly string[];
  required: readonly string[];
  exclusive?: readonly (readonly string[])[];
  dash?: readonly string[];
  /** Flags that may be given again, the last one winning as argparse's default store does. */
  lastWins?: readonly string[];
};

/**
 * @public What only `parseArgsWith` returns, so only it should read a spec that declares these.
 * Tests read it until a command with positionals or repeats imports it.
 */
export type ArgsSpec = Spec & {
  /** Flags argparse appends (`action="append"`): every value is kept, in order. */
  repeat?: readonly string[];
  /** Positional names in parser order; optional unless `required` lists them. */
  positionals?: readonly string[];
};

export type ArgparseSpec = Spec & {
  usage?: string;
  ints?: readonly string[];
  variadic?: readonly string[];
  aliases?: Readonly<Record<string, string>>;
  complete?: boolean;
  positionals?: readonly string[];
  onChoiceError?: (name: string, value: string, choices: readonly string[]) => string | undefined;
  deferCloseChoice?: boolean;
  suggestCloseChoice?: boolean;
};

export type Flags = ReadonlyMap<string, string | true>;
export type Rules = {
  token: (token: string) => void;
  value: (value: string, name: string) => boolean;
};

export type Args = {
  /** The last value of each given flag. */
  flags: Flags;
  repeated: ReadonlyMap<string, readonly string[]>;
  positionals: readonly string[];
};
export const usageError = (command: string, tail: string, problem: string): string =>
  `usage: orch.py ${command} [options]${tail}\norch.py ${command}: error: ${problem}\n`;

const NEG_NUM_RE = pythonRegex(String.raw`^-\.?\d`);
const PY_INT_RE = pythonRegex(String.raw`^[ \t\n\v\f\r]*[+-]?[0-9](?:_?[0-9])*[ \t\n\v\f\r]*\Z`);
const isOptionLike = (t: string): boolean => t.startsWith("-") && t !== "-" && !NEG_NUM_RE.test(t);
const isValue = (s: Spec, n: string, v: string | undefined): v is string =>
  v !== undefined && (!v.startsWith("-") || (v === "-" && (s.dash?.includes(n) ?? false)));

function matched(a: string, b: string): number {
  let [best, atA, atB] = [0, 0, 0];
  let runs = new Map<number, number>();
  for (let i = 0; i < a.length; i++) {
    const next = new Map<number, number>();
    for (let j = 0; j < b.length; j++) {
      if (a[i] !== b[j]) continue;
      const size = (runs.get(j - 1) ?? 0) + 1;
      next.set(j, size);
      if (size > best) [best, atA, atB] = [size, i - size + 1, j - size + 1];
    }
    runs = next;
  }
  return best === 0
    ? 0
    : best +
        matched(a.slice(0, atA), b.slice(0, atB)) +
        matched(a.slice(atA + best), b.slice(atB + best));
}

/** `get_close_matches(word, choices, n=1)`: ratio >= cutoff, ties to the larger string. */
export function closestMatch(
  word: string,
  choices: readonly string[],
  cutoff = 0.6,
  requireUnique = false,
): string | undefined {
  if (word.length >= 200 || choices.some((c) => c.length >= 200))
    deferNow("value too long to match");
  let found: [number, string] | undefined;
  let tied = false;
  for (const choice of choices) {
    const total = choice.length + word.length;
    const score = total === 0 ? 1 : (2 * matched(choice, word)) / total;
    if (score < cutoff) continue;
    if (found === undefined || score > found[0]) {
      found = [score, choice];
      tied = false;
    } else if (score === found[0]) {
      tied = true;
      if (choice > found[1]) found = [score, choice];
    }
  }
  return requireUnique && tied ? undefined : found?.[1];
}

function checkValue(
  rules: Rules,
  spec: Spec,
  name: string,
  value: string | undefined,
): asserts value is string {
  if (!isValue(spec, name, value) || !rules.value(value, name))
    deferNow("flag value needs argparse");
  const choices = spec.valued[name] ?? null;
  if (choices !== null && !choices.includes(value)) deferNow("invalid choice");
}

/** The checks argparse runs once every token is read: exclusive groups, then required names. */
function checkPresence(spec: ArgsSpec, found: Flags, positionals: number): void {
  for (const group of spec.exclusive ?? [])
    if (group.filter((name) => found.has(name)).length > 1) deferNow("exclusive flags clash");
  const names = spec.positionals ?? [];
  const isRequired = (name: string) => spec.required.includes(name);
  const lastRequired = names.findLastIndex(isRequired);
  // argparse saves tokens for a later required positional; reading in order cannot.
  if (positionals < names.length && !names.slice(0, lastRequired + 1).every(isRequired))
    deferNow("positional needs argparse");
  const missing = spec.required.filter((name) => {
    const slot = spec.positionals?.indexOf(name) ?? -1;
    return slot < 0 ? !found.has(name) : slot >= positionals;
  });
  if (missing.length === 0) return;
  const problem = `the following arguments are required: ${missing.join(", ")}`;
  finish(handled(2, [], usageError(spec.command, spec.usageTail ?? "", problem)));
}

/**
 * Positionals in one unbroken run, optionally opened or split by a single `--`. argparse hands
 * out interrupted runs, and a bare or second `--`, differently across versions, so those defer.
 */
function positionalReader(rules: Rules, names: readonly string[], argv: readonly string[]) {
  const values: string[] = [];
  let ended = false;
  let last = -1;
  /** True when the token at `at` was `--` or a positional. */
  const take = (token: string, at: number): boolean => {
    const separator = token === "--";
    if (names.length === 0 || (!ended && !separator && token.startsWith("-"))) return false;
    if (values.length > 0 && last !== at - 1) deferNow("positional needs argparse");
    last = at;
    if (separator) {
      if (ended || at + 1 === argv.length) deferNow("separator needs argparse");
      ended = true;
      return true;
    }
    const name = names[values.length];
    if (name === undefined || !rules.value(token, name)) deferNow("positional needs argparse");
    values.push(token);
    return true;
  };
  return { values, take };
}

/**
 * Strict `--flag value` / `--flag=value` reader. Everything argparse treats specially defers:
 * text outside `rules`, abbreviations, `--help`, unknown flags, undeclared positionals or
 * repeats, exclusive-group clashes, and values that start with `-` (but a lone `-` for `dash`
 * flags) or fall outside the choices.
 *
 * @public Imported by tests until a command with positionals or repeats needs it.
 */
export function parseArgsWith(rules: Rules, spec: ArgsSpec, argv: readonly string[]): Args {
  const found = new Map<string, string | true>();
  const repeated = new Map<string, string[]>();
  const names = spec.positionals ?? [];
  const positionals = positionalReader(rules, names, argv);
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    rules.token(token);
    if (positionals.take(token, at)) continue;
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    const appends = spec.repeat?.includes(name) ?? false;
    if (found.has(name) && !appends && !(spec.lastWins?.includes(name) ?? false))
      deferNow("repeated flag");
    if (spec.switches.includes(name) && cut < 0) {
      found.set(name, true);
      continue;
    }
    if (!Object.hasOwn(spec.valued, name)) deferNow("flag needs argparse");
    const value = cut < 0 ? argv[++at] : token.slice(cut + 1);
    checkValue(rules, spec, name, value);
    found.set(name, value);
    if (appends) repeated.set(name, [...(repeated.get(name) ?? []), value]);
  }
  checkPresence(spec, found, positionals.values.length);
  return { flags: found, repeated, positionals: positionals.values };
}

/** `parseArgsWith` for a command with flags only. */
export const parseFlagsWith = (rules: Rules, spec: Spec, argv: readonly string[]): Flags =>
  parseArgsWith(rules, spec, argv).flags;

const err = (spec: ArgparseSpec, problem: string): never =>
  finish(
    handled(
      2,
      [],
      spec.usage !== undefined
        ? `usage: ${spec.usage}\norch.py ${spec.command}: error: ${problem}\n`
        : usageError(spec.command, spec.usageTail ?? "", problem),
    ),
  );

function resolveFlag(spec: ArgparseSpec, name: string, all: readonly string[]): string {
  if (all.includes(name)) return name;
  if (spec.complete === true && name.startsWith("--") && name.length >= 3) {
    const matches = all.filter((flag) => flag.startsWith(name));
    if (matches.length === 1 && matches[0] !== undefined) return matches[0];
    if (matches.length > 1)
      err(spec, `ambiguous option: ${name} could match ${matches.join(", ")}`);
  }
  if (spec.complete !== true) deferNow("flag needs argparse");
  return err(spec, `unrecognized arguments: ${name}`);
}

function checkChoice(spec: ArgparseSpec, flag: string, value: string): void {
  const choices = spec.valued[flag] ?? null;
  if (choices === null || choices.includes(value)) return;
  let hint = "";
  if (spec.deferCloseChoice === true || spec.suggestCloseChoice === true) {
    const close = closestMatch(value, choices);
    if (close !== undefined) {
      if (spec.deferCloseChoice === true)
        deferNow("argparse suggests a command with the script path");
      hint = `; did you mean ${pyRepr(close)}?`;
    }
  }
  const extra = spec.onChoiceError?.(flag, value, choices) ?? "";
  err(
    spec,
    `argument ${flag}: invalid choice: ${pyRepr(value)}; valid values: ${choices.join("|")}${hint}${extra}`,
  );
}

type ParseState = {
  flags: Map<string, string | true>;
  seen: Map<string, string>;
  positionals: string[];
};

function markExclusive(
  spec: ArgparseSpec,
  seen: Map<string, string>,
  dest: string,
  used: string,
): void {
  for (const group of spec.exclusive ?? []) {
    if (!group.includes(dest)) continue;
    for (const other of group)
      if (other !== dest && seen.has(other))
        err(spec, `argument ${used}: not allowed with argument ${seen.get(other)}`);
  }
  if (!seen.has(dest)) seen.set(dest, used);
}

function consumeValued(
  spec: ArgparseSpec,
  resolved: string,
  dest: string,
  argv: readonly string[],
  at: number,
  inline: string | undefined,
  state: ParseState,
): number {
  const raw = inline ?? argv[at + 1];
  if (raw === undefined || (inline === undefined && isOptionLike(raw)))
    return err(spec, `argument ${resolved}: expected one argument`);
  if (spec.ints?.includes(resolved) === true && !PY_INT_RE.test(raw))
    err(spec, `argument ${resolved}: invalid int value: ${pyRepr(raw)}`);
  checkChoice(spec, resolved, raw);
  markExclusive(spec, state.seen, dest, resolved);
  state.flags.set(dest, raw);
  return inline === undefined ? at + 1 : at;
}

function consumeOption(
  spec: ArgparseSpec,
  all: readonly string[],
  argv: readonly string[],
  at: number,
  state: ParseState,
): number {
  const token = argv[at] ?? "";
  const cut = token.indexOf("=");
  const resolved = resolveFlag(spec, cut < 0 ? token : token.slice(0, cut), all);
  const dest = spec.aliases?.[resolved] ?? resolved;
  const inline = cut < 0 ? undefined : token.slice(cut + 1);
  if (spec.switches.includes(resolved)) {
    if (inline !== undefined)
      err(spec, `argument ${resolved}: ignored explicit argument ${pyRepr(inline)}`);
    markExclusive(spec, state.seen, dest, resolved);
    state.flags.set(dest, true);
    return at;
  }
  if (spec.variadic?.includes(resolved) !== true)
    return consumeValued(spec, resolved, dest, argv, at, inline, state);
  markExclusive(spec, state.seen, dest, resolved);
  let next = at;
  if (inline === undefined)
    while (next + 1 < argv.length && !isOptionLike(argv[next + 1] ?? "")) next++;
  state.flags.set(dest, "");
  return next;
}

/** Python `argparse` reader for full specs: aliases, `nargs="*"`, `--`, `-`, `-\.?\d`, repeats. */
export function parseArgparse(
  spec: ArgparseSpec,
  argv: readonly string[],
): { flags: Map<string, string | true>; positionals: string[]; help: boolean } {
  const all = [...Object.keys(spec.valued), ...spec.switches, ...(spec.variadic ?? [])];
  const state: ParseState = { flags: new Map(), seen: new Map(), positionals: [] };
  let [help, ended] = [false, false];
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (!ended && token === "--") ended = true;
    else if (!ended && (token === "-h" || token === "--help")) {
      help = true;
      break;
    } else if (ended || !isOptionLike(token)) state.positionals.push(token);
    else at = consumeOption(spec, all, argv, at, state);
  }
  if (!help) {
    const missing = [
      ...(spec.positionals ?? []).slice(state.positionals.length),
      ...spec.required.filter((name) => !state.flags.has(spec.aliases?.[name] ?? name)),
    ];
    if (missing.length > 0)
      err(spec, `the following arguments are required: ${missing.join(", ")}`);
  }
  return { flags: state.flags, positionals: state.positionals, help };
}
