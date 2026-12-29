import { pyRepr } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { skillFile } from "../../skill-dir.ts";
import { shellQuote } from "../../supervision/text.ts";
import { closestMatch } from "../ledger/log-refusals.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { helpText } from "../shared/help.ts";
import {
  isAmbiguousArgparseValue,
  isArgparseValue as isValue,
  isAsciiText,
  type Parsed,
} from "./args.ts";
import { nonAscii, requireSnapshotEnvironment } from "./snapshot-host.ts";
import { unrecognized } from "./snapshot-tick-hints.ts";

const VALUED = ["--from", "--out", "--assets", "--repo", "--repo-dir", "--now"];
const VISIBLE = ["-h", "--help", "--full", "--now", "--from", "--out", "--assets", "--repo"];
const OPTIONS = [...VISIBLE, "--repo-dir", "--idempotency-key"];
const ADAPTERS = ["codex", "t3"];
const MISSING = "the following arguments are required: LISTING";
const USAGE = "usage: orch.py snapshot [options]";
const ROOT = "usage: orch.py [-h] <command> ...";
const command = (...args: string[]): string =>
  ["python3", skillFile("scripts/orch.py"), "snapshot", ...args].map(shellQuote).join(" ");
const usage = (problem: string, top = false): SelectionResult =>
  handled(
    2,
    [],
    top
      ? `${ROOT}\norch.py: error: ${problem}\n`
      : `${USAGE}\norch.py snapshot: error: ${problem}\n`,
  );

function unknownOptions(options: string[], hasListing: boolean): SelectionResult {
  // Missing LISTING reports only unknown long options. With a listing, argparse
  // includes short options and positional leftovers in the original order.
  const shown = hasListing ? options : options.filter((token) => token.startsWith("--"));
  if (shown.length === 0) return usage(MISSING);
  const unknown = unrecognized(shown, VISIBLE, command("--help"));
  return hasListing ? usage(unknown, true) : usage(MISSING + "\n" + unknown);
}

function invalidAdapter(
  argv: readonly string[],
  at: number,
  glued: boolean,
  value: string,
  env: NodeJS.ProcessEnv,
  validateExample: boolean,
): SelectionResult {
  if (!isAsciiText(value)) return deferNow("harness choice needs argparse");
  const problem = `argument --from: invalid choice: ${pyRepr(value)}; valid values: codex|t3`;
  // Python reparses the corrected argv once, with suggestions disabled.
  if (!validateExample) return usage(problem);
  const match = closestMatch(value, ADAPTERS);
  if (match === undefined) return usage(problem);
  const corrected = [...argv];
  corrected[at] = glued ? "--from=" + match : match;
  const example = snapshotArgs(corrected, env, false);
  const fix = "flags" in example ? "\ncorrected example: " + command(...corrected) : "";
  return usage(problem + `; did you mean ${pyRepr(match)}?` + fix);
}

function unmodelledOption(token: string): boolean {
  const name = token.split("=", 1)[0] ?? "";
  return (
    name.startsWith("--") &&
    !OPTIONS.includes(name) &&
    OPTIONS.some((option) => option.startsWith(name))
  );
}

function optionError(
  argv: readonly string[],
  at: number,
  name: string,
  value: string | undefined,
  cut: number,
  env: NodeJS.ProcessEnv,
  plain: boolean,
  validateExample: boolean,
): SelectionResult | undefined {
  if (cut < 0 && value !== undefined && isAmbiguousArgparseValue(value))
    return deferNow("flag value needs argparse");
  if (value === undefined || (cut < 0 && !isValue(value)))
    return plain
      ? usage(`argument ${name === "--repo" ? "--repo/--repo-dir" : name}: expected one argument`)
      : deferNow("flag value needs argparse");
  if (name === "--from" && !ADAPTERS.includes(value))
    return plain
      ? invalidAdapter(argv, at, cut >= 0, value, env, validateExample)
      : deferNow("harness choice needs argparse");
  if (name !== "--from" && name !== "--now" && strip(value) === "") {
    if (nonAscii(value)) deferNow("path form needs Python");
    if (!plain) deferNow("empty path is an argparse error");
    return handled(1, [
      `error: ${name} requires a non-empty path`,
      `error: 1 problem(s); action: supply a non-empty path to ${name}; see ${command("--help")}`,
    ]);
  }
  return undefined;
}

function renderHelp(help: string | undefined, cut: number, token: string): SelectionResult {
  if (help === undefined || (cut >= 0 && !isAsciiText(token)))
    return deferNow("flag needs argparse");
  if (cut >= 0)
    return usage(`argument -h/--help: ignored explicit argument ${pyRepr(token.slice(cut + 1))}`);
  return { kind: "handled", exitCode: 0, stdout: help, stderr: "" };
}

function appendUnknown(unknown: string[], name: string, token: string): void {
  if (
    !isAsciiText(token) ||
    isAmbiguousArgparseValue(token) ||
    name.startsWith("-h") ||
    token.startsWith("-=") ||
    OPTIONS.includes(name)
  )
    deferNow("flag needs argparse");
  unknown.push(token);
}

function switchFlag(
  name: string,
  token: string,
  cut: number,
  flags: Map<string, string | true>,
  help: string | undefined,
): SelectionResult | boolean {
  if (name !== "--full") return false;
  if (cut >= 0) {
    const value = token.slice(cut + 1);
    if (help === undefined || !isAsciiText(value)) deferNow("flag needs argparse");
    return usage(`argument --full: ignored explicit argument ${pyRepr(value)}`);
  }
  flags.set(name, true);
  return true;
}

function argumentError(
  unknown: string[],
  positionals: string[],
  help: string | undefined,
): SelectionResult {
  if (help === undefined || unknown.some((token) => !isAsciiText(token)))
    return deferNow("flag needs argparse");
  return unknown.length > 0 ? unknownOptions(unknown, positionals.length > 0) : usage(MISSING);
}

function checkTokens(argv: readonly string[]): void {
  if (argv.some((token) => token.includes("\0"))) deferNow("NUL byte cannot come from a shell");
  const separator = argv.indexOf("--");
  if ((separator < 0 ? argv : argv.slice(0, separator)).some(unmodelledOption))
    deferNow("flag needs argparse");
}

// A separator inside the listing run is consumed. After another option
// closed that run, argparse leaves the separator itself among the extras.
function appendRemainder(
  argv: readonly string[],
  at: number,
  ended: boolean,
  positionals: string[],
  unknown: string[],
): void {
  const target = ended ? unknown : positionals;
  for (let i = ended ? at : at + 1; i < argv.length; i++) target.push(argv[i] ?? "");
}

/** Exact snapshot options and syntax replies, before host or listing reads. */
export function snapshotArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  validateExample = true,
): Parsed | SelectionResult {
  checkTokens(argv);
  requireSnapshotEnvironment(env);
  const help = helpText("snapshot", ["--help"], env);
  const flags = new Map<string, string | true>();
  const positionals: string[] = [],
    unknown: string[] = [];
  let ended = false;
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (token === "--") {
      appendRemainder(argv, at, ended, positionals, unknown);
      break;
    }
    if (isValue(token)) {
      (ended ? unknown : positionals).push(token);
      continue;
    }
    ended = positionals.length > 0;
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    if (name === "-h" || name === "--help") return renderHelp(help, cut, token);
    const full = switchFlag(name, token, cut, flags, help);
    if (full === true) continue;
    if (full !== false) return full;
    if (!VALUED.includes(name)) {
      appendUnknown(unknown, name, token);
      continue;
    }
    const value = cut < 0 ? argv[++at] : token.slice(cut + 1);
    const error = optionError(argv, at, name, value, cut, env, help !== undefined, validateExample);
    if (error !== undefined) return error;
    flags.set(name === "--repo-dir" ? "--repo" : name, value ?? "");
  }
  if (unknown.length > 0 || positionals.length === 0) {
    return argumentError(unknown, positionals, help);
  }
  return { flags, positionals };
}
