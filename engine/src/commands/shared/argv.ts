import { deferNow, finish, handled } from "./result.ts";

export type Spec = {
  command: string;
  /** Text after `[options]` in the usage line. */
  usageTail?: string;
  /** Flags that take one value, with their argparse choices (null: free text). */
  valued: Readonly<Record<string, readonly string[] | null>>;
  switches: readonly string[];
  required: readonly string[];
  /** Flag sets argparse rejects together; a clash defers because the message names the pair. */
  exclusive?: readonly (readonly string[])[];
  /** Flags whose value may be a lone `-`, which argparse reads as a value, not an option. */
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

export type Flags = ReadonlyMap<string, string | true>;

/** Per-command text rules: `token` defers on a bad token, `value` accepts a flag value. */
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

/** The argparse "required arguments" usage error: the one failure decided here. */
export const usageError = (command: string, tail: string, problem: string): string =>
  `usage: orch.py ${command} [options]${tail}\norch.py ${command}: error: ${problem}\n`;

/** A token argparse reads as `name`'s value: one without a leading `-`, or a lone `-` (`dash`). */
const isValue = (spec: Spec, name: string, value: string | undefined): value is string =>
  value !== undefined &&
  (!value.startsWith("-") || (value === "-" && (spec.dash?.includes(name) ?? false)));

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
