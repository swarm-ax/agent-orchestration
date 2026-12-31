import { helpText } from "../commands/shared/help.ts";
import { DISPATCH_CHECK_SPEC } from "../commands/shared/namespace-specs.ts";
import { pyRepr } from "../core/policy-text.ts";
import { strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { stripUrlCredentials } from "../plan-catalog/ref-credentials.ts";
import { advisoryLine, argumentChoice, example, hints, usage } from "./dispatch-argv-errors.ts";
import { handled, type readArgs, withoutPython } from "./result.ts";

const command = DISPATCH_CHECK_SPEC.command;
const helpFlags = ["-h", "--help"];
const actions = DISPATCH_CHECK_SPEC.actions;
const names = [...helpFlags, ...actions.flatMap((action) => action.flags)];
const authority = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9+.-]*://([^/?#]*)`);
const urlControls = pythonRegex(String.raw`[\t\r\n]`, "g");
const urlDelimiters = pythonRegex(String.raw`[/?:#@]`, "g");
const negative = pythonRegex(String.raw`^-\.?\p{Nd}`);
type Args = ReturnType<typeof readArgs>;
type Parsed = { args: Args; advisory: boolean } | { result: ReturnType<typeof handled> };

function split(token: string): { name: string; inline: string | undefined } {
  const cut = token.indexOf("=");
  return cut < 0
    ? { name: token, inline: undefined }
    : { name: token.slice(0, cut), inline: token.slice(cut + 1) };
}

function options(token: string): string[] {
  const { name } = split(token);
  if (names.includes(name)) return [name];
  if (token.startsWith("-h")) return ["-h"];
  if (token.startsWith("--") || (name === "-" && token !== "-"))
    return names.filter((flag) => flag.startsWith(name));
  return [];
}

const isValue = (token: string): boolean =>
  token !== "--" &&
  options(token).length === 0 &&
  (!token.startsWith("-") || token === "-" || token.includes(" ") || negative.test(token));

const failure = (stderr: string, advisory = false): Parsed => ({
  result: handled(
    2,
    [],
    [...(advisory ? [advisoryLine] : []), stderr.endsWith("\n") ? stderr.slice(0, -1) : stderr],
  ),
});

// The Python subparser cleans ref spellings before argparse can echo them in a diagnostic.
function cleanRefs(argv: string[]): void {
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (token === "--") break;
    const { name, inline } = split(token);
    if (!name.startsWith("--r")) continue;
    const matches = options(name);
    if (!matches.includes("--ref") && !(matches.length === 0 && name.startsWith("--ref"))) continue;
    const value = inline ?? argv[at + 1];
    if (value === undefined || (inline === undefined && value.startsWith("-"))) continue;
    const host = authority.exec(strip(value).replace(urlControls, ""))?.[1];
    if (host !== undefined) {
      // urlsplit rejects authorities where normalization introduces a reserved delimiter.
      const normalized = host.replace(urlDelimiters, "").normalize("NFKC");
      if (normalized !== normalized.replace(urlDelimiters, ""))
        throw new RangeError("Invalid URL authority");
    }
    const clean = stripUrlCredentials(value);
    if (inline === undefined) argv[at + 1] = clean;
    else argv[at] = `${name}=${clean}`;
  }
}

function invalidChoice(
  argv: readonly string[],
  at: number,
  name: string,
  value: string,
  choices: readonly string[],
  validate: boolean,
  lead: readonly string[],
): string {
  const { message, replacement } = argumentChoice(name, value, choices, validate);
  if (replacement === undefined) return message;
  const corrected = [...argv];
  const spelling = argv[at] ?? "";
  if (spelling.includes("=")) corrected[at] = `${split(spelling).name}=${replacement}`;
  else corrected[at + 1] = replacement;
  return "args" in parse(corrected, {}, true, lead)
    ? message + "\ncorrected example: " + example(corrected, lead)
    : message;
}

function missingRef(argv: readonly string[]): string {
  const separator = argv.indexOf("--");
  const unknown = argv.slice(0, separator < 0 ? undefined : separator).filter((token) => {
    const { name } = split(token);
    return name.startsWith("--") && options(name).length === 0;
  });
  return (
    "the following arguments are required: --ref" +
    (unknown.length === 0 ? "" : "\nunrecognized arguments: " + unknown.join(" ") + hints(unknown))
  );
}

type HelpEnv = Readonly<Record<string, string | undefined>> | undefined;

type Attempt = {
  argv: readonly string[];
  env: HelpEnv;
  advisory: boolean;
  validate: boolean;
  flags: Args["flags"];
  fail: (problem: string) => Parsed;
  lead: readonly string[];
};

function consumeSwitch(
  name: string,
  token: string,
  inline: string | undefined,
  attempt: Attempt,
  help: boolean,
): Parsed | undefined {
  const { advisory, env, fail } = attempt;
  if (inline !== undefined && (name !== "-h" || token.startsWith("-h=")))
    return fail(
      `argument ${help ? "-h/--help" : name}: ignored explicit argument ${pyRepr(inline)}`,
    );
  if (help) {
    const allowPython = !withoutPython() && env?.AO_ALLOW_PYTHON !== "0";
    const stdout = helpText(command, ["--help"], env, allowPython);
    return {
      result:
        stdout === undefined
          ? { status: "defer", reason: "dispatch help output encoding or colour" }
          : {
              status: "handled",
              exitCode: 0,
              stdout,
              stderr: advisory ? advisoryLine + "\n" : "",
            },
    };
  }
  attempt.flags.set(name, true);
  return undefined;
}

function consume(attempt: Attempt, at: number, name: string, token: string): Parsed | number {
  const { argv, advisory, validate, flags, fail, lead } = attempt;
  const { inline } = split(token);
  const action = actions.find((candidate) => candidate.flags.includes(name));
  if (action === undefined || action.kind === "store_true")
    return consumeSwitch(name, token, inline, attempt, action === undefined) ?? at;
  const value = inline ?? argv[at + 1];
  if (value === undefined || (inline === undefined && !isValue(value)))
    return fail(`argument ${name}: expected one argument`);
  if (action.path === true && strip(value) === "")
    return {
      result: handled(
        1,
        [
          `error: ${name} requires a non-empty path`,
          `error: 1 problem(s); action: supply a non-empty path to ${name}; see ${example(["--help"])}`,
        ],
        advisory ? [advisoryLine] : [],
      ),
    };
  if (action.choices !== undefined && !action.choices.includes(value))
    return fail(invalidChoice(argv, at, name, value, action.choices, validate, lead));
  if (
    (name === "--selection" && flags.has("--expected")) ||
    (name === "--expected" && flags.has("--selection"))
  )
    return fail(
      `argument ${name}: not allowed with argument ${name === "--expected" ? "--selection" : "--expected"}`,
    );
  flags.set(name, value);
  return inline === undefined ? at + 1 : at;
}

function parse(
  input: readonly string[],
  env: HelpEnv,
  validate: boolean,
  lead: readonly string[],
): Parsed {
  const argv = [...input];
  try {
    cleanRefs(argv);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return failure(usage("invalid --ref URL; supply a valid URL without credentials"));
  }
  const advisory = argv.some((token, at) => token !== input[at]);
  const fail = (problem: string): Parsed => failure(usage(problem), advisory);
  const flags: Args["flags"] = new Map();
  const attempt: Attempt = { argv, env, advisory, validate, flags, fail, lead };
  const extras: string[] = [];
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (token === "--") {
      extras.push(...argv.slice(at));
      break;
    }
    const matches = options(token);
    if (matches.length > 1)
      return fail(`ambiguous option: ${token} could match ${matches.join(", ")}`);
    const name = matches[0];
    if (name === undefined) {
      extras.push(token);
      continue;
    }
    const step = consume(attempt, at, name, token);
    if (typeof step !== "number") return step;
    at = step;
  }
  if (!flags.has("--ref")) return fail(missingRef(argv));
  if (!flags.has("--selection") && !flags.has("--expected"))
    return fail("one of the arguments --selection --expected is required");
  if (extras.length > 0)
    return failure(
      "usage: orch.py [-h] <command> ...\norch.py: error: unrecognized arguments: " +
        extras.join(" ") +
        hints(extras),
      advisory,
    );
  return { args: { flags, positionals: [] }, advisory };
}

export function parseDispatchArgs(
  argv: readonly string[],
  env: HelpEnv,
  lead: readonly string[] = [],
): Parsed {
  return parse(argv, env, false, lead);
}

export function withRefAdvisory(result: ReturnType<typeof handled>): ReturnType<typeof handled> {
  return result.status === "handled"
    ? {
        status: result.status,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: advisoryLine + "\n" + result.stderr,
      }
    : result;
}
