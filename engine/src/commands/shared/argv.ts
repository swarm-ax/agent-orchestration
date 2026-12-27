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
};

export type Flags = ReadonlyMap<string, string | true>;

/** Per-command text rules: `token` defers on a bad token, `value` accepts a flag value. */
export type Rules = {
  token: (token: string) => void;
  value: (value: string, name: string) => boolean;
};

/** The argparse "required arguments" usage error: the one failure decided here. */
export const usageError = (command: string, tail: string, problem: string): string =>
  `usage: orch.py ${command} [options]${tail}\norch.py ${command}: error: ${problem}\n`;

/** A token argparse reads as `name`'s value: one without a leading `-`, or a lone `-` (`dash`). */
const isValue = (spec: Spec, name: string, value: string | undefined): value is string =>
  value !== undefined &&
  (!value.startsWith("-") || (value === "-" && (spec.dash?.includes(name) ?? false)));

/**
 * Strict `--flag value` / `--flag=value` reader. Everything argparse treats specially defers:
 * text outside `rules`, abbreviations, `--help`, positionals, unknown or repeated flags,
 * exclusive-group clashes, and values that start with `-` (but a lone `-` for `dash` flags) or
 * fall outside the choices.
 */
export function parseFlagsWith(rules: Rules, spec: Spec, argv: readonly string[]): Flags {
  const found = new Map<string, string | true>();
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    rules.token(token);
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    if (found.has(name)) deferNow("repeated flag");
    if (spec.switches.includes(name) && cut < 0) {
      found.set(name, true);
      continue;
    }
    if (!Object.hasOwn(spec.valued, name)) deferNow("flag needs argparse");
    const value = cut < 0 ? argv[++at] : token.slice(cut + 1);
    if (!isValue(spec, name, value) || !rules.value(value, name))
      deferNow("flag value needs argparse");
    const choices = spec.valued[name] ?? null;
    if (choices !== null && !choices.includes(value)) deferNow("invalid choice");
    found.set(name, value);
  }
  for (const group of spec.exclusive ?? [])
    if (group.filter((name) => found.has(name)).length > 1) deferNow("exclusive flags clash");
  const missing = spec.required.filter((name) => !found.has(name));
  if (missing.length > 0) {
    const problem = `the following arguments are required: ${missing.join(", ")}`;
    finish(handled(2, [], usageError(spec.command, spec.usageTail ?? "", problem)));
  }
  return found;
}
