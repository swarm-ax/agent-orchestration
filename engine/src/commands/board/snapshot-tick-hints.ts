import { pyRepr } from "../../core/entry.ts";
import { closestMatch } from "../ledger/log-refusals.ts";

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
