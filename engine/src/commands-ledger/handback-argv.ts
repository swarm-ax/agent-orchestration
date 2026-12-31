import { isAscii, isPrintable, shellQuote } from "../commands-dispatch/pycompat.ts";
import { parseFlagsWith } from "../commands/shared/argv.ts";
import { stripUrlCredentials } from "../plan-catalog/ref-credentials.ts";
import { pyStrip, text, type Flags, type Spec } from "./argv.ts";
import { deferNow } from "./types.ts";

/** The corrective command the unreadable-report refusal prints (`orch.py handback ...`). */
export function rerun(flags: Flags, preserved: readonly string[], designBlock = true): string {
  const ref = text(flags, "--ref");
  const parts = [
    "orch.py",
    "handback",
    "--report",
    flags.has("--report") ? text(flags, "--report") : "None",
    "--ref",
    isPrintable(ref) ? ref : "<ref>",
  ];
  if (flags.has("--expect-pr")) parts.push("--expect-pr");
  if (designBlock && flags.has("--design-block")) parts.push("--design-block");
  for (const name of preserved) if (flags.has(name)) parts.push(name, text(flags, name));
  return parts.map(shellQuote).join(" ");
}

const PATH_FLAGS = new Set([
  "--report",
  "--receipt",
  "--assets",
  "--repo-dir",
  "--catalog",
  "--ledger",
]);

/** Read the name separately from a glued value so a control character in --ref reaches handback. */
export function handbackFlags(argv: readonly string[], spec: Spec): Flags {
  return parseFlagsWith(
    {
      token: (token) => {
        if (!isPrintable(token) && !token.startsWith("--ref=")) deferNow("non-ASCII argument");
      },
      value: (value, name) => {
        if (PATH_FLAGS.has(name) && pyStrip(value) === "") deferNow("blank path needs Python");
        if (name === "--run-id" || name === "--effective") return isPrintable(value);
        return name === "--ref" ? isAscii(value) : value !== "" && isPrintable(value);
      },
    },
    spec,
    argv,
  );
}

export function safeArguments(argv: readonly string[]): { args: string[]; advisory: string } {
  let advisory = "";
  const args: string[] = [];
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at] ?? "";
    const next = argv[at + 1];
    const separate = arg === "--ref" && next !== undefined && !next.startsWith("-");
    if (!separate && !arg.startsWith("--ref=")) {
      args.push(arg);
      continue;
    }
    const value = separate ? (argv[++at] ?? "") : arg.slice(6);
    let clean: string;
    try {
      clean = stripUrlCredentials(value);
    } catch {
      return deferNow("invalid ref URL needs argparse");
    }
    if (value !== clean)
      advisory = "advisory: removed URL credentials or forge query/fragment from --ref\n";
    args.push(`--ref=${clean}`);
  }
  return { args, advisory };
}
