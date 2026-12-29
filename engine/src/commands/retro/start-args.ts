// The flags of `log --event retro --phase start` and `--claim [--defer-rows]`; anything else defers.
import { parseFlags, text, type Flags, type Spec } from "../../commands-ledger/argv.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { deferNow } from "../shared/result.ts";

const RETRO: Spec = {
  command: "log",
  valued: {
    "--event": ["retro"],
    "--repo": null,
    "--phase": ["start"],
    "--now": null,
    "--claim": null,
    "--defer-rows": null,
  },
  switches: ["--if-due"],
  required: [],
};

const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]*\Z`);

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
    if (
      ["--event", "--repo", "--phase", "--now", "--claim", "--defer-rows"].includes(
        rest.at(-1) ?? "",
      )
    )
      deferNow("flag value needs argparse");
    const value = inline ? token.slice("--closed-issue=".length) : argv[++at];
    if (value === undefined || value === "" || value.startsWith("-"))
      deferNow("flag value needs argparse");
    if (!PRINTABLE.test(value)) deferNow("non-ASCII argument");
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
  /** `--defer-rows` as given; absent without it. */
  deferred: string | undefined;
  closed: ReadonlySet<string>;
};

export function retroArgs(argv: readonly string[]): RetroArgs {
  const { rest, closed } = closedIssues(argv);
  const flags = parseFlags(RETRO, rest);
  const ifDue = flags.has("--if-due");
  const claim = flags.has("--claim") ? text(flags, "--claim") : undefined;
  if (claim === undefined && !flags.has("--phase")) deferNow("retro without --phase or --claim");
  if (claim !== undefined && flags.has("--phase")) deferNow("--phase with --claim is refused");
  if (claim !== undefined && ifDue) deferNow("--if-due with --claim is refused");
  if (closed.size > 0 && !ifDue) deferNow("--closed-issue needs --if-due");
  const deferred = flags.has("--defer-rows") ? text(flags, "--defer-rows") : undefined;
  if (claim === undefined && deferred !== undefined) deferNow("--defer-rows without a claim");
  const repo = text(flags, "--repo");
  if (repo.trim() === "") deferNow("a blank repository name");
  return { flags, repo, ifDue, claim, deferred, closed };
}
