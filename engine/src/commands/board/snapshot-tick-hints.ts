import { pyRepr } from "../../core/entry.ts";
import { closestMatch } from "../ledger/log-refusals.ts";
import { deferNow } from "../selection/types.ts";

/** Match _flag_hints: preserve every extra, but print each long-option hint once. */
export function unrecognized(
  options: string[],
  visible: readonly string[],
  helpCommand: string,
): string {
  const hints = new Set<string>();
  for (const token of options) {
    const flag = token.split("=", 1)[0] ?? "";
    if (!flag.startsWith("--") || flag === "--") continue;
    const match = closestMatch(flag, visible, 0.8);
    hints.add(
      match === undefined
        ? `see ${helpCommand} for supported flags`
        : `unknown flag ${pyRepr(flag)}; did you mean ${pyRepr(match)}?`,
    );
  }
  return [`unrecognized arguments: ${options.join(" ")}`, ...hints].join("\n");
}

// argparse scans options before executing actions (including help). Keep argv intact
// for diagnostics, corrected examples and values containing additional equals signs.
export function optionNames(argv: readonly string[], options: readonly string[]): string[] {
  if (argv.some((token) => token.includes("\0"))) deferNow("NUL byte cannot come from a shell");
  const names: string[] = [];
  for (const token of argv) {
    if (token === "--") break;
    const name = token.split("=", 1)[0] ?? "";
    if (!name.startsWith("--") || options.includes(name)) {
      names.push(name);
      continue;
    }
    const matches = options.filter((option) => option.startsWith(name));
    // _ArgumentParser._get_option_tuples hides the checkout alias when
    // another match exists, preserving --r as shorthand for --repo.
    if (matches.length > 1 && matches.includes("--repo-dir"))
      matches.splice(matches.indexOf("--repo-dir"), 1);
    if (matches.length > 1) deferNow("flag needs argparse");
    names.push(matches[0] ?? name);
  }
  return names;
}
