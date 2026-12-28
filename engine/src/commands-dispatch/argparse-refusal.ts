import { helpText, mayColourUsage } from "../commands/shared/help.ts";
/**
 * What `dispatch-check`'s Python parser answers by itself: `--help`, and the refusals agents reach (a
 * last flag with no value, the ambiguous `--repo`, unrecognized arguments). A refusal is answered
 * only when it is the single problem in the call, so no other argparse message can come first.
 */
import { pythonRegex } from "../parity/regex.ts";
import { skillFile } from "../skill-dir.ts";
import type { DispatchEnv, DispatchResult } from "./result.ts";

const words = (text: string): string[] => text.split(" ");

/** Every option of the Python parser but `--idempotency-key`, which takes a path of its own. */
const switches = words("--full --resumed --final-review --pay-per-use-approved");
const valued = words(
  "--assets --now --catalog --base --head --repo-dir --repo-name --ref --harness --selection " +
    "--worker-run --expected --observed --ledger --role --complexity --risk --provider --model " +
    "--effort --service-tier --executed-model",
);
const options = [...switches, ...valued, "-h", "--help", "--idempotency-key"];
const choices = new Map([
  ["--role", words("implementer reviewer orchestrator")],
  ["--complexity", words("trivial standard hard frontier")],
  ["--risk", words("low medium high")],
]);

/** Printable ASCII: anything else changes how Python spells the message. */
const plain = pythonRegex(String.raw`^[ -~]*\Z`);
const longFlag = pythonRegex(String.raw`^--[a-z0-9][a-z0-9-]*\Z`);
/** `shlex.join` leaves these unquoted. */
const unquoted = pythonRegex(String.raw`^[A-Za-z0-9_@%+=:,./-]+\Z`);

/**
 * `difflib` suggests a flag from a similarity of 0.8; the shared letters bound it from above. A
 * prefix of an option is an argparse abbreviation, not an unknown flag.
 */
function unknownFlag(name: string): boolean {
  if (!longFlag.test(name)) return false;
  return options.every((option) => {
    if (option.startsWith(name)) return false;
    const rest = option.split("");
    let shared = 0;
    for (const letter of name) {
      const at = rest.indexOf(letter);
      if (at < 0) continue;
      rest.splice(at, 1);
      shared += 1;
    }
    return 10 * shared < 4 * (name.length + option.length);
  });
}

type Scan = {
  seen: Set<string>;
  extras: string[];
  ambiguous: boolean;
  /** The last token, a valued flag with nothing after it. */
  missing: string | undefined;
};

/** A token argparse reads as `name`'s value; only `--observed` is allowed the lone `-`. */
const isValue = (name: string, value: string | undefined): value is string =>
  value !== undefined && (!value.startsWith("-") || (value === "-" && name === "--observed"));

/** The call's one possible problem, or `undefined` for anything argparse could read otherwise. */
function scan(argv: readonly string[]): Scan | undefined {
  const found: Scan = { seen: new Set(), extras: [], ambiguous: false, missing: undefined };
  let trailing = false; // a plain word here joins the unrecognized arguments
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (!token.startsWith("-")) {
      if (!trailing) return undefined;
      found.extras.push(token);
      continue;
    }
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    trailing = false;
    if (switches.includes(name)) {
      if (cut >= 0 || found.seen.has(name)) return undefined;
    } else if (valued.includes(name)) {
      if (found.seen.has(name)) return undefined;
      if (cut < 0 && at === argv.length - 1) found.missing = name;
      else {
        const value = cut < 0 ? argv[++at] : token.slice(cut + 1);
        if (!isValue(name, value)) return undefined;
        if (choices.get(name)?.includes(value) === false) return undefined;
      }
    } else if (token === "--repo") {
      // Both `--repo-dir` and `--repo-name` start with it.
      if (found.ambiguous || !isValue(token, argv[++at])) return undefined;
      found.ambiguous = true;
      continue;
    } else if (unknownFlag(name)) {
      found.extras.push(token);
      trailing = true;
      continue;
    } else return undefined;
    found.seen.add(name);
  }
  return found;
}

const refusal = (stderr: string): DispatchResult => ({
  status: "handled",
  exitCode: 2,
  stdout: "",
  stderr,
});

const subcommandRefusal = (problem: string): DispatchResult =>
  refusal(
    "usage: orch.py dispatch-check [options] [--repo-dir DIR]\n" +
      `orch.py dispatch-check: error: ${problem}\n`,
  );

/** Python's refusal of `argv`, or `undefined` when the call is not one of the modelled ones. */
function argparseRefusal(argv: readonly string[], env: DispatchEnv): DispatchResult | undefined {
  // A URL can draw an advisory before Python parses.
  if (argv.some((token) => !plain.test(token) || token.includes("://"))) return undefined;
  const found = scan(argv);
  if (found === undefined || mayColourUsage(env.env)) return undefined;
  const { seen, extras, ambiguous, missing } = found;
  const problems = [ambiguous, extras.length > 0, missing !== undefined].filter(Boolean);
  if (problems.length !== 1) return undefined;
  const has = (flag: string): boolean => seen.has(flag) || missing === flag;
  if (has("--selection") && has("--expected")) return undefined;
  if (missing !== undefined) return subcommandRefusal(`argument ${missing}: expected one argument`);
  // Without either, Python reports the required group before anything unrecognized.
  if (!has("--selection") && !has("--expected")) return undefined;
  if (ambiguous)
    return subcommandRefusal("ambiguous option: --repo could match --repo-dir, --repo-name");
  const script = skillFile("scripts/orch.py");
  if (!unquoted.test(script)) return undefined;
  return refusal(
    "usage: orch.py [-h] <command> ...\n" +
      `orch.py: error: unrecognized arguments: ${extras.join(" ")}\n` +
      `see python3 ${script} dispatch-check --help for supported flags\n`,
  );
}

/** Python's answer from parsing alone, or `undefined` when the command body has to run. */
export function parserAnswer(
  argv: readonly string[],
  env: DispatchEnv,
): DispatchResult | undefined {
  const help = helpText("dispatch-check", argv);
  if (help !== undefined) return { status: "handled", exitCode: 0, stdout: help, stderr: "" };
  return argparseRefusal(argv, env);
}
