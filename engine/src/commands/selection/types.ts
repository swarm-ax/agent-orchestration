import { pythonRegex } from "../../parity/regex.ts";

/** Inputs the caller resolves once; nothing here reads the process environment. */
export type SelectionEnv = {
  cwd: string;
  /** assets.yaml (`$AGENT_ORCHESTRATION_ASSETS` or the per-user default). */
  assetsPath: string;
  /** Harness detection; without it, assets with harness overlays defer. */
  env?: Readonly<Record<string, string | undefined>>;
};

/** `defer` means: run the Python oracle (fail closed, never a guess). */
export type SelectionResult =
  | { kind: "handled"; exitCode: number; stdout: string; stderr: string }
  | { kind: "defer"; reason: string };

class Deferral extends Error {}

export function deferNow(reason: string): never {
  throw new Deferral(reason);
}

export function guarded(run: () => SelectionResult): SelectionResult {
  try {
    return run();
  } catch (error) {
    if (error instanceof Deferral) return { kind: "defer", reason: error.message };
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

type Flags = Map<string, string | true>;

/** Strict `--flag value` / `--flag=value` reader; anything else defers to argparse. */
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
      if (value === undefined || (cut < 0 && value.startsWith("--"))) deferNow("flag value");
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
