import { pyRepr } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { skillFile } from "../../skill-dir.ts";
import { shellQuote } from "../../supervision/text.ts";
import { closestMatch } from "../ledger/log-refusals.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { helpText } from "../shared/help.ts";
import type { Parsed } from "./args.ts";
import { nonAscii, requireSnapshotEnvironment } from "./snapshot-host.ts";

const VALUED = ["--from", "--out", "--assets", "--repo", "--repo-dir", "--now"];
const VISIBLE = ["-h", "--help", "--full", "--now", "--from", "--out", "--assets", "--repo"];
const OPTIONS = [...VISIBLE, "--repo-dir", "--idempotency-key"];
const ADAPTERS = ["codex", "t3"];
const MISSING = "the following arguments are required: LISTING";
const USAGE = "usage: orch.py snapshot [options]";
const ROOT = "usage: orch.py [-h] <command> ...";
const ASCII = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);
const negative = pythonRegex(String.raw`^-?(?:[0-9]+|[0-9]*\.[0-9]+)\Z`);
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
  const hints = new Set<string>();
  for (const token of options) {
    const flag = token.split("=", 1)[0] ?? "";
    const match = closestMatch(flag, VISIBLE, 0.8);
    hints.add(
      match === undefined
        ? `see ${command("--help")} for supported flags`
        : `unknown flag ${pyRepr(flag)}; did you mean ${pyRepr(match)}?`,
    );
  }
  const unknown = [`unrecognized arguments: ${options.join(" ")}`, ...hints].join("\n");
  return hasListing ? usage(unknown, true) : usage(MISSING + "\n" + unknown);
}

function invalidAdapter(
  argv: readonly string[],
  at: number,
  glued: boolean,
  value: string,
  env: NodeJS.ProcessEnv,
): SelectionResult {
  if (!ASCII.test(value)) return deferNow("harness choice needs argparse");
  const problem = `argument --from: invalid choice: ${pyRepr(value)}; valid values: codex|t3`;
  const match = closestMatch(value, ADAPTERS);
  if (match === undefined) return usage(problem);
  if (argv.filter((token) => token === "--from" || token.startsWith("--from=")).length > 1)
    return deferNow("repeated flag needs argparse");
  const corrected = [...argv];
  corrected[at] = glued ? "--from=" + match : match;
  const example = snapshotArgs(corrected, env);
  const fix = "flags" in example ? "\ncorrected example: " + command(...corrected) : "";
  return usage(problem + `; did you mean ${pyRepr(match)}?` + fix);
}

const isValue = (token: string): boolean =>
  !token.startsWith("-") || token === "-" || negative.test(token);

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
): SelectionResult | undefined {
  if (cut < 0 && value !== undefined && !isValue(value) && !OPTIONS.includes(value))
    return deferNow("flag value needs argparse");
  if (value === undefined || (cut < 0 && !isValue(value)))
    return plain
      ? usage(`argument ${name === "--repo" ? "--repo/--repo-dir" : name}: expected one argument`)
      : deferNow("flag value needs argparse");
  if (name === "--from" && !ADAPTERS.includes(value))
    return plain
      ? invalidAdapter(argv, at, cut >= 0, value, env)
      : deferNow("harness choice needs argparse");
  if (name !== "--from" && name !== "--now" && strip(value) === "") {
    if (nonAscii(value)) deferNow("path form needs Python");
    if (!plain || !ASCII.test(value)) deferNow("empty path is an argparse error");
    return handled(1, [
      `error: ${name} requires a non-empty path`,
      `error: 1 problem(s); action: supply a non-empty path to ${name}; see ${command("--help")}`,
    ]);
  }
  return undefined;
}

function renderHelp(help: string | undefined, cut: number): SelectionResult {
  if (help === undefined || cut >= 0) return deferNow("flag needs argparse");
  return { kind: "handled", exitCode: 0, stdout: help, stderr: "" };
}

function appendUnknown(unknown: string[], name: string, token: string): void {
  if (!ASCII.test(token) || name.includes(" ") || !name.startsWith("--") || OPTIONS.includes(name))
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
    if (help === undefined || !ASCII.test(value)) deferNow("flag needs argparse");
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
  if (help === undefined) return deferNow("flag needs argparse");
  return unknown.length > 0 ? unknownOptions(unknown, positionals.length > 0) : usage(MISSING);
}

/** Exact snapshot options and syntax replies, before host or listing reads. */
export function snapshotArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Parsed | SelectionResult {
  if (argv.some((token) => token.includes("\0"))) deferNow("NUL byte cannot come from a shell");
  if (argv.some(unmodelledOption)) deferNow("flag needs argparse");
  requireSnapshotEnvironment(env);
  const help = helpText("snapshot", ["--help"], env);
  const flags = new Map<string, string | true>();
  const positionals: string[] = [],
    unknown: string[] = [];
  let ended = false;
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (isValue(token)) {
      if (ended) deferNow("positional or short flag needs argparse");
      positionals.push(token);
      continue;
    }
    ended = positionals.length > 0;
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    if (name === "-h" || name === "--help") return renderHelp(help, cut);
    const full = switchFlag(name, token, cut, flags, help);
    if (full === true) continue;
    if (full !== false) return full;
    if (!VALUED.includes(name)) {
      appendUnknown(unknown, name, token);
      continue;
    }
    const value = cut < 0 ? argv[++at] : token.slice(cut + 1);
    const error = optionError(argv, at, name, value, cut, env, help !== undefined);
    if (error !== undefined) return error;
    flags.set(name === "--repo-dir" ? "--repo" : name, value ?? "");
  }
  if (unknown.length > 0 || positionals.length === 0) {
    return argumentError(unknown, positionals, help);
  }
  return { flags, positionals };
}
