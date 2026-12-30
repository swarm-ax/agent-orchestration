import { strip } from "../../core/yaml.ts";
import { pythonOutputIsUtf8 } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { Deferral as CommandDeferral, SelectionRefusal } from "../shared/result.ts";

export { deferralReason } from "../shared/result.ts";

export { modelledText, utf8 } from "../../host/text.ts";

/** Inputs the caller resolves once. */
export type SelectionEnv = {
  cwd: string;
  /** assets.yaml (`$AGENT_ORCHESTRATION_ASSETS` or the per-user default). */
  assetsPath: string;
  /** Harness detection; without it, assets with harness overlays defer, and the
   * encoding is that of the process environment. */
  env?: Readonly<Record<string, string | undefined>>;
};

/** `defer` means: run the Python oracle (fail closed, never a guess). */
export type SelectionResult =
  | { kind: "handled"; exitCode: number; stdout: string; stderr: string }
  | { kind: "defer"; reason: string };

class Deferral extends CommandDeferral {}

export function deferNow(reason: string): never {
  throw new Deferral(reason);
}

/** A command that reads nothing, not even a flag, where Python may not read and write UTF-8. */
export const guardedUtf8 = (env: SelectionEnv, run: () => SelectionResult): SelectionResult =>
  pythonOutputIsUtf8(env.env ?? process.env)
    ? guarded(run)
    : { kind: "defer", reason: "Python output is not UTF-8" };

export function guarded(run: () => SelectionResult): SelectionResult {
  try {
    return run();
  } catch (error) {
    if (error instanceof SelectionRefusal && error.result.status === "handled")
      return handled(error.result.exitCode, [], error.result.stderr);
    if (error instanceof CommandDeferral) return { kind: "defer", reason: error.message };
    throw error;
  }
}

export const handled = (exitCode: number, lines: string[], stderr = ""): SelectionResult => ({
  kind: "handled",
  exitCode,
  stdout: lines.map((line) => line + "\n").join(""),
  stderr,
});

export const action = (text: string): string => "action: " + text;

const integer = pythonRegex(String.raw`^-?[0-9]+$`);

export function wholeNumber(text: string): number {
  if (!integer.test(text) || !Number.isSafeInteger(Number(text))) deferNow("integer text");
  return Number(text);
}

// ASCII digits only: what argparse calls a negative number differs between Python versions.
const negative = pythonRegex(String.raw`^-(?:[0-9]+|[0-9]*\.[0-9]+)$`);
// A dash token with a space is a value unless it can name a long option or `-h`.
const spaced = pythonRegex(String.raw`^-(?![-h=])[^ ]* `);
const dashValue = (value: string): boolean =>
  value === "-" || negative.test(value) || spaced.test(value);
// Python refuses a blank path while parsing, before the command runs.
const PATHS = ["--assets", "--repo"];

type Flags = Map<string, string | true>;

/**
 * Strict `--flag value` / `--flag=value` reader; anything else defers to argparse. So do a valued
 * flag given twice (argparse checks every occurrence) and a blank path.
 */
export function readFlags(
  argv: readonly string[],
  valued: readonly string[],
  switches: readonly string[],
): Flags {
  const found: Flags = new Map();
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    if (switches.includes(name) && cut < 0) found.set(name, true);
    else if (valued.includes(name)) {
      const value = cut < 0 ? argv[++at] : token.slice(cut + 1);
      if (value === undefined) deferNow("flag value");
      if (PATHS.includes(name) && strip(value) === "") deferNow("blank path");
      if (cut < 0 && value.startsWith("-") && !dashValue(value)) deferNow("flag value");
      if (found.has(name)) deferNow("repeated flag");
      found.set(name, value);
    } else deferNow("flag needs argparse");
  }
  return found;
}

/** A non-empty string flag value, or `fallback`. */
export function flagText(flags: Flags, name: string, fallback: string): string {
  const value = flags.get(name);
  return typeof value === "string" && value !== "" ? value : fallback;
}
