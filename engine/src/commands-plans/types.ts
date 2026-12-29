import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { noteHandlerError } from "../commands/shared/handler-error.ts";
import { Deferral as CommandDeferral } from "../commands/shared/result.ts";
import { ASCII, pyPrintable } from "../host/text.ts";
export { rstrip } from "../host/text.ts";
import { pythonRegex } from "../parity/regex.ts";

/** Inputs the caller resolves once; nothing here reads the process environment. */
export type PlansEnv = {
  cwd: string;
  /** assets.yaml (`$AGENT_ORCHESTRATION_ASSETS` or the per-user default). */
  assetsPath: string;
  /** `HOME`, the base of Python's `expanduser("~")`. */
  home: string;
  /** Git top level of `cwd`, or `cwd` itself outside a repository. */
  repoRoot: string;
  /** Locale and Python output encoding, supplied by the command router. */
  env?: Readonly<Record<string, string | undefined>>;
};

/** `defer` means: run the Python oracle (fail closed, never a guess). */
export type PlanCommandResult =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };

class Deferral extends CommandDeferral {}

export function deferNow(reason: string): never {
  throw new Deferral(reason);
}

export function guarded(run: () => PlanCommandResult): PlanCommandResult {
  try {
    return run();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (!(error instanceof CommandDeferral)) noteHandlerError(error);
    return {
      status: "defer",
      reason: error instanceof CommandDeferral ? reason : `handler failed: ${reason}`,
    };
  }
}

/** A result whose stdout holds the lines and whose stderr is empty; non-ASCII output defers. */
export function handled(exitCode: number, lines: readonly string[]): PlanCommandResult {
  const stdout = lines.map((line) => line + "\n").join("");
  if (!isAscii(stdout)) deferNow("non-ASCII output");
  return { status: "handled", exitCode, stdout, stderr: "" };
}

export const refusal = (text: string): PlanCommandResult => handled(1, ["action: " + text]);

const leading = pythonRegex(String.raw`^[ \t\n\v\f\r\x1c-\x1f]+`);
const trailing = pythonRegex(String.raw`[ \t\n\v\f\r\x1c-\x1f]+$`);

export const isAscii = (text: string): boolean => ASCII.test(text);

/** `str.isprintable()` for ASCII text; any other character defers. */
export function isPrintable(text: string): boolean {
  if (!isAscii(text)) deferNow("non-ASCII text");
  return pyPrintable(text);
}

/** `text.rstrip(char)` for one character. */
export function trimEnd(text: string, char: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === char) end--;
  return text.slice(0, end);
}

/** Only a clean ENOENT proves absence: a dangling link, ENOTDIR or a permission error is not it. */
export function absent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** `str.strip()` (or `lstrip()` without `tail`) for ASCII text. */
export function pyStrip(text: string, tail = true): string {
  const rest = text.replace(leading, "");
  return tail ? rest.replace(trailing, "") : rest;
}

type Parsed = { flags: Map<string, string | true>; positionals: string[] };

/**
 * Strict reader for `--flag value`, `--flag=value` and switches. Anything argparse could treat
 * differently defers: unknown or abbreviated flags, repeats, `--`, values or positionals with a
 * leading `-` and a missing value. Positionals after a flag defer unless `anywhere` is set,
 * because argparse hands an optional positional to the first chunk it can.
 */
export function readArgs(
  argv: readonly string[],
  valued: readonly string[],
  switches: readonly string[],
  anywhere = false,
): Parsed {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (!token.startsWith("-")) {
      if (flags.size > 0 && !anywhere) deferNow("positional after a flag");
      positionals.push(token);
      continue;
    }
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    if (flags.has(name)) deferNow("repeated flag");
    if (switches.includes(name) && cut < 0) {
      flags.set(name, true);
    } else if (valued.includes(name)) {
      const value = cut < 0 ? argv[++at] : token.slice(cut + 1);
      if (value === undefined || value.startsWith("-")) deferNow("flag value");
      flags.set(name, value);
    } else deferNow("flag needs argparse");
  }
  return { flags, positionals };
}

export const flagValue = (parsed: Parsed, name: string): string | undefined => {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
};

const plansBeside = (env: PlansEnv): string => dirname(resolve(env.cwd, env.assetsPath));

/**
 * The oracle reads assets.yaml, the plans directory, the ledger and the repository policy before
 * it validates anything. Only a sandbox where none of them exists has one fixed outcome, so any
 * of them (or an assets directory that is not a directory) defers.
 */
export function requirePristine(env: PlansEnv): void {
  const beside = plansBeside(env);
  const paths = [
    resolve(env.cwd, env.assetsPath),
    join(beside, "plans"),
    join(beside, "ledger.jsonl"),
    join(env.repoRoot, ".agents", "orchestration.md"),
    join(env.repoRoot, "AGENTS.md"),
  ];
  const listed = statSync(beside, { throwIfNoEntry: false })?.isDirectory() === true;
  if (!listed || !paths.every(absent)) deferNow("state on disk");
}

/**
 * `_item_path` for a bare plan name that names no file in the working directory: the plan is
 * `plans/<name>.md` beside assets.yaml, which `requirePristine` proved absent. Any other spelling
 * (a path, `~`, `.`, a name that exists) defers. Returns the real path the oracle would print.
 */
export function missingPlan(env: PlansEnv, plan: string): string {
  const odd = plan === "" || plan === "." || plan === ".." || plan.startsWith("~");
  if (odd || plan.includes("/") || !isPrintable(plan) || !absent(resolve(env.cwd, plan)))
    deferNow("plan is not a bare name that is absent");
  const base = realpathSync(plansBeside(env));
  if (!isAscii(base)) deferNow("non-ASCII plans directory");
  return join(base, "plans", plan.endsWith(".md") ? plan : plan + ".md");
}
