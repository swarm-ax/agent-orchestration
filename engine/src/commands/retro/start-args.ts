// The flags of `log --event retro --phase start` and `--claim`; anything else defers.
import { parseFlags, text, type Flags, type Spec } from "../../commands-ledger/argv.ts";
import { refuse } from "../../commands-retro/types.ts";
import { cleanRef } from "../../projection/clean-ref.ts";

const RETRO: Spec = {
  command: "log",
  valued: {
    "--event": ["retro"],
    "--repo": null,
    "--phase": ["start"],
    "--now": null,
    "--claim": null,
  },
  switches: ["--if-due"],
  required: [],
};

/** `--closed-issue` repeats, which the flag reader does not; the other flags are returned. */
function closedIssues(argv: readonly string[]): { rest: string[]; closed: Set<string> } {
  const rest: string[] = [];
  const closed = new Set<string>();
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    const inline = token.startsWith("--closed-issue=");
    if (token !== "--closed-issue" && !inline) {
      rest.push(token);
      continue;
    }
    // Between a flag and its value, argparse refuses the call.
    if (["--event", "--repo", "--phase", "--now", "--claim"].includes(rest.at(-1) ?? ""))
      refuse("pass a value for each flag in the retro log command", "flag value needs argparse");
    const value = inline ? token.slice("--closed-issue=".length) : argv[++at];
    if (value === undefined || value === "" || value.startsWith("-"))
      refuse("pass a value for each flag in the retro log command", "flag value needs argparse");
    closed.add(cleanRef(value) ?? "item");
  }
  return { rest, closed };
}

export type RetroArgs = {
  flags: Flags;
  repo: string;
  ifDue: boolean;
  /** The claim of the retro to close; absent when one is opened. */
  claim: string | undefined;
  closed: ReadonlySet<string>;
};

export function retroArgs(argv: readonly string[]): RetroArgs {
  const { rest, closed } = closedIssues(argv);
  const flags = parseFlags(RETRO, rest);
  const ifDue = flags.has("--if-due");
  const claim = flags.has("--claim") ? text(flags, "--claim") : undefined;
  if (claim === undefined && !flags.has("--phase"))
    refuse(
      "pass --phase start to open a retro or --claim to close one",
      "retro without --phase or --claim",
    );
  if (claim !== undefined && flags.has("--phase"))
    refuse("choose --phase start or --claim", "--phase with --claim is refused");
  if (claim !== undefined && ifDue)
    refuse("remove --if-due when closing a claim", "--if-due with --claim is refused");
  if (closed.size > 0 && !ifDue)
    refuse("use --closed-issue with --phase start --if-due", "--closed-issue needs --if-due");
  const repo = text(flags, "--repo");
  if (repo.trim() === "") refuse("pass a repository name with --repo", "a blank repository name");
  return { flags, repo, ifDue, claim, closed };
}
