import { sanitizeRefArgs } from "../../commands-routing/argv-ref.ts";
import { pyRepr } from "../../core/entry.ts";
import { closestMatch } from "../../parity/difflib.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { skillFile } from "../../skill-dir.ts";
import { shellQuote } from "../../supervision/text.ts";
import { syntax, projectArgs, actionLabel } from "./argv-specs.ts";
import { helpText, mayColourUsage } from "./help.ts";
import { deferNow, finish, finishedResult, handled } from "./result.ts";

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
  options?: readonly string[];
  visible?: readonly string[];
  paths?: readonly string[];
  positionals?: readonly string[];
  onChoiceError?: (name: string, value: string, choices: readonly string[]) => string | undefined;
  prefix?: readonly string[];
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
const PY_INT_RE = pythonRegex(String.raw`^\p{White_Space}*[+-]?\d(?:_?\d)*\p{White_Space}*\Z`);
const WORD_BREAK = pythonRegex(String.raw`\s+`);
const BLANK_RE = pythonRegex(String.raw`^\s*\Z`);
export { closestMatch };

/** Validate the original invocation before a handler removes positionals or splits modes. */
export function validateSyntax(
  command: string,
  argv: readonly string[],
  env?: Parameters<typeof helpText>[2],
): Parsed {
  const spec = syntax[command];
  if (spec === undefined || mayColourUsage(env)) deferNow("argparse words this refusal");
  return readSyntax(spec, argv);
}

function readSyntax(spec: ArgparseSpec, argv: readonly string[]) {
  const result = parseArgparse(spec, argv);
  if (result.help) {
    const stdout = helpText(spec.command, ["--help"]);
    if (stdout === undefined) deferNow("version-dependent help");
    finish({ status: "handled", exitCode: 0, stdout, stderr: result.advisory });
  }
  return result;
}

/** A mode may implement fewer flags or choices than argparse. Only the full grammar can refuse. */
export function parseArgsWith(rules: Rules, spec: ArgsSpec, argv: readonly string[]): Args {
  const sliced = ["item", "plan", "log", "retro-check", "select"].includes(spec.command);
  const { command, switches, valued, required } = spec;
  const grammar: ArgparseSpec = (sliced ? undefined : syntax[command]) ?? {
    command,
    usageTail: spec.usageTail ?? "",
    switches,
    required,
    exclusive: spec.exclusive ?? [],
    positionals: spec.positionals ?? [],
    complete: !sliced,
    options: ["-h", "--help", ...Object.keys(valued), ...switches],
    valued: sliced ? {} : valued,
  };
  const { flags, positionals, occurrences, extras, advisory } = readSyntax(grammar, argv);
  if (extras.length || positionals.length > (spec.positionals?.length ?? 0))
    deferNow("flag needs argparse");
  if (advisory) deferNow("sanitized ref needs command handling");
  return projectArgs(spec, rules, flags, positionals, occurrences);
}

export const parseFlagsWith = (rules: Rules, spec: Spec, argv: readonly string[]): Flags =>
  parseArgsWith(rules, spec, argv).flags;

function err(spec: ArgparseSpec, problem: string): never {
  const action = ["pause", "resume"].includes(spec.command) ? "\naction: " + helpExample(spec) : "";
  const usage = spec.usage ?? `orch.py ${spec.command} [options]${spec.usageTail ?? ""}`;
  finish(handled(2, [], `usage: ${usage}\norch.py ${spec.command}: error: ${problem}${action}\n`));
}

const flagName = (token: string): string => token.split("=", 1)[0] ?? "";

function optionMatches(spec: ArgparseSpec, token: string, all: readonly string[]): string[] {
  const name = flagName(token);
  if (all.includes(name)) return [name];
  if (token.startsWith("-h")) return ["-h"];
  if (spec.complete !== true || !token.startsWith("--") || token === "--") return [];
  const matches = all.filter((flag) => flag.startsWith(name));
  return matches.length > 1 && spec.aliases?.["--repo-dir"] === "--repo"
    ? matches.filter((flag) => flag !== "--repo-dir")
    : matches;
}

function isOptionLike(token: string, matches: readonly string[]): boolean {
  return (
    matches.length > 0 ||
    token === "--" ||
    (token.startsWith("-") && token !== "-" && !NEG_NUM_RE.test(token) && !token.includes(" "))
  );
}

function helpExample(spec: ArgparseSpec): string {
  return `python3 ${shellQuote(skillFile("scripts/orch.py"))} ${spec.command} --help`;
}

function unknownProblem(spec: ArgparseSpec, extras: readonly string[]): string {
  const hints = new Set<string>();
  for (const token of extras) {
    const flag = flagName(token);
    if (spec.visible === undefined || !flag.startsWith("--") || flag === "--") continue;
    const match = flag.length < 200 ? closestMatch(flag, spec.visible, 0.8) : undefined;
    hints.add(
      match === undefined
        ? `see ${helpExample(spec)} for supported flags`
        : `unknown flag ${pyRepr(flag)}; did you mean ${pyRepr(match)}?`,
    );
  }
  return [`unrecognized arguments: ${extras.join(" ")}`, ...hints].join("\n");
}

function checkPath(spec: ArgparseSpec, flag: string, value: string): void {
  if (spec.paths?.includes(flag) === true && BLANK_RE.test(value))
    finish(
      handled(1, [
        `error: ${flag} requires a non-empty path`,
        `error: 1 problem(s); action: supply a non-empty path to ${flag}; see ${helpExample(spec)}`,
      ]),
    );
}

function example(spec: ArgparseSpec, args: string[]): string {
  try {
    const parsed = parseArgparse(spec, args, false);
    if (parsed.help) return "";
    const command = [...(spec.prefix ?? []), spec.command, ...parsed.safe];
    const line = ["python3", skillFile("scripts/orch.py"), ...command].map(shellQuote).join(" ");
    return "\ncorrected example: " + line;
  } catch (error) {
    if (!finishedResult(error)) throw error;
  }
  return "";
}

function checkChoice(
  spec: ArgparseSpec,
  flag: string,
  value: string,
  tokens: readonly Token[],
  index: number,
  inline: boolean,
  suggest: boolean,
): void {
  const choices = spec.valued[flag] ?? null;
  if (choices === null || choices.includes(value)) return;
  let hint = "";
  if (spec.complete === true && suggest) {
    const close = value.length < 200 ? closestMatch(value, choices, 0.6, true) : undefined;
    if (close !== undefined) {
      hint = `; did you mean ${pyRepr(close)}?`;
      const corrected = tokens.map((t) => t.text);
      corrected[index] = inline ? flagName(corrected[index] ?? "") + "=" + close : close;
      hint += example(spec, corrected);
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
  occurrences: [string, string | true, string][];
  positionals: string[];
  extras: string[];
};
type Token = { text: string; matches: string[]; optional: boolean };

function markExclusive(spec: ArgparseSpec, flags: Flags, dest: string, used: string): void {
  for (const group of spec.exclusive ?? []) {
    if (!group.includes(dest)) continue;
    for (const other of group)
      if (other !== dest && flags.has(other))
        err(spec, `argument ${used}: not allowed with argument ${actionLabel(spec, other)}`);
  }
}

function consumeOption(
  spec: ArgparseSpec,
  { text, matches }: Token,
  tokens: readonly Token[],
  at: number,
  state: ParseState,
  suggest: boolean,
): number {
  if (matches.length > 1) err(spec, `ambiguous option: ${text} could match ${matches.join(", ")}`);
  const resolved = matches[0];
  if (resolved === undefined) {
    state.extras.push(text);
    return at;
  }
  const dest = spec.aliases?.[resolved] ?? resolved;
  const label = actionLabel(spec, resolved);
  const cut = text.indexOf("=");
  const inline =
    cut < 0 || (resolved === "-h" && !text.startsWith("-h=")) ? undefined : text.slice(cut + 1);
  const { value, end } = optionValue(spec, resolved, tokens, at, inline, suggest);
  markExclusive(spec, state.flags, dest, label);
  state.flags.set(dest, value);
  if (spec.variadic?.includes(resolved) === true && inline === undefined) {
    if (end === at && spec.command === "launch")
      err(spec, "argument --paths: expected at least one argument");
    for (const arg of tokens.slice(at + 1, end + 1)) {
      state.flags.set(dest, arg.text);
      state.occurrences.push([dest, arg.text, text]);
    }
  } else state.occurrences.push([dest, value, text]);
  return end;
}

function optionValue(
  spec: ArgparseSpec,
  flag: string,
  tokens: readonly Token[],
  at: number,
  inline: string | undefined,
  suggest: boolean,
): { value: string | true; end: number } {
  const label = actionLabel(spec, flag);
  if (label === "-h/--help" || spec.switches.includes(flag)) {
    if (inline !== undefined)
      err(spec, `argument ${label}: ignored explicit argument ${pyRepr(inline)}`);
    return { value: true, end: at };
  }
  if (spec.variadic?.includes(flag) === true) {
    let end = at;
    if (inline !== undefined) checkPath(spec, flag, inline);
    else
      for (const token of tokens.slice(at + 1)) {
        if (token.optional) break;
        checkPath(spec, flag, token.text);
        end++;
      }
    return { value: inline ?? "", end };
  }
  const next = tokens[at + 1];
  const raw = inline ?? (next?.optional === false ? next.text : undefined);
  if (raw === undefined) return err(spec, `argument ${label}: expected one argument`);
  checkPath(spec, flag, raw);
  if (spec.ints?.includes(flag) === true && !PY_INT_RE.test(raw))
    err(spec, `argument ${label}: invalid int value: ${pyRepr(raw)}`);
  const attached = inline !== undefined;
  checkChoice(spec, flag, raw, tokens, attached ? at : at + 1, attached, suggest);
  return { value: raw, end: inline === undefined ? at + 1 : at };
}

type Parsed = ParseState & { help: boolean; advisory: string; safe: readonly string[] };
export function parseArgparse(spec: ArgparseSpec, argv: readonly string[], suggest = true): Parsed {
  const { argv: safe, advisory } =
    spec.complete === true && spec.options?.includes("--ref") === true
      ? sanitizeRefArgs(
          { ordered: spec.options },
          argv,
          () => err(spec, "invalid --ref URL; supply a valid URL without credentials"),
          spec.command === "item",
        )
      : { argv, advisory: "" };
  try {
    return { ...parseTokens(spec, safe, suggest), advisory, safe };
  } catch (error) {
    const result = finishedResult(error);
    if (
      result?.status === "handled" &&
      result.exitCode === 1 &&
      spec.command === "launch" &&
      argv.includes("--print-brief")
    )
      finish(handled(1, [], advisory + result.stdout));
    if (advisory && result?.status === "handled") result.stderr = advisory + result.stderr;
    throw error;
  }
}

function parseTokens(spec: ArgparseSpec, argv: readonly string[], suggest: boolean) {
  const { options, switches, valued, variadic = [] } = spec;
  const all = options ?? ["-h", "--help", ...Object.keys(valued), ...switches, ...variadic];
  const tokens = argv.map((text) => {
    const matches = optionMatches(spec, text, all);
    return { text, matches, optional: isOptionLike(text, matches) };
  });
  const state: ParseState = { flags: new Map(), occurrences: [], positionals: [], extras: [] };
  let ended = false;
  let lastPositional = -1;
  const slots = spec.positionals?.length ?? 0;
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at];
    if (token === undefined) break;
    if (!ended && token.text === "--") {
      ended = true;
      if (slots === 0 || (state.positionals.length >= slots && lastPositional !== at - 1))
        state.extras.push("--");
    } else if (!ended && token.optional) {
      at = consumeOption(spec, token, tokens, at, state, suggest);
      if (state.flags.has("--help") || state.flags.has("-h")) return { ...state, help: true };
    } else if (state.positionals.length < slots || spec.complete !== true) {
      const name = spec.positionals?.[state.positionals.length];
      if (name !== undefined) checkChoice(spec, name, token.text, tokens, at, false, suggest);
      lastPositional = at;
      state.positionals.push(token.text);
    } else state.extras.push(token.text);
  }
  checkArgparsePresence(spec, argv, tokens, state, suggest);
  return { ...state, help: false };
}

function checkArgparsePresence(
  spec: ArgparseSpec,
  argv: readonly string[],
  tokens: readonly Token[],
  state: ParseState,
  suggest: boolean,
): void {
  const missing = spec.required.filter((name) => {
    const pos = spec.positionals?.indexOf(name) ?? -1;
    return pos < 0
      ? !state.flags.has(spec.aliases?.[name] ?? name)
      : (spec.positionals ?? []).slice(0, pos + 1).filter((x) => spec.required.includes(x)).length >
          state.positionals.length;
  });
  if (missing.length > 0) {
    const stop = argv.indexOf("--");
    const unknown = tokens
      .slice(0, stop < 0 ? tokens.length : stop)
      .filter(({ text, matches }) => text.startsWith("--") && matches.length === 0)
      .map(({ text }) => text);
    const detail = unknown.length === 0 ? "" : `\n${unknownProblem(spec, unknown)}`;
    err(spec, `the following arguments are required: ${missing.join(", ")}${detail}`);
  }
  if (spec.complete === true && state.extras.length > 0) {
    let problem = unknownProblem(spec, state.extras);
    const [title] = state.extras;
    if (
      suggest &&
      spec.command === "item" &&
      state.positionals[1] === "add" &&
      state.extras.length === 1 &&
      title !== undefined &&
      !title.startsWith("-")
    ) {
      const corrected = [...argv];
      corrected.splice(corrected.indexOf("add"), 1);
      const single = title.trim() !== "" && title.trim().split(WORD_BREAK).length === 1;
      const stop = corrected.indexOf("--");
      if (!state.flags.has("--new") && single)
        corrected.splice(stop < 0 ? corrected.length : stop, 0, "--new");
      problem += example(spec, corrected);
    }
    if (spec.visible === undefined || ["pause", "resume"].includes(spec.command))
      err(spec, problem);
    finish(handled(2, [], `usage: orch.py [-h] <command> ...\norch.py: error: ${problem}\n`));
  }
}
