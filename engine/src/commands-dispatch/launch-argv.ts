// `launch` CLI flag parsing reusing Lane 8's shared `argv.ts` reader and `clock.ts` (P-Select-Now+Tel 1b, #618).
import { flagStamp, stampToNow } from "../commands/ledger/clock.ts";
import { parseArgsWith, type ArgsSpec, type Flags } from "../commands/shared/argv.ts";
import { pythonRegex } from "../parity/regex.ts";
import type { LaunchClock } from "./launch-compiled.ts";
import { pyStrip } from "./pycompat.ts";
import { deferNow } from "./result.ts";

const execution = ["--out", "--run-id", "--resume", "--codex-profile", "--run-resume"];
const pathFlags = new Set(["--out", "--paths", "--check-brief", "--ledger"]);
const missingOptions = ["--available", "--harness", "--phase"];
const PARENT = pythonRegex(String.raw`(?:^|/)\.\./`);

const LAUNCH_ARGS: ArgsSpec = {
  command: "launch",
  valued: {
    "--check-brief": null,
    "--brief-role": null,
    "--ref": null,
    "--parent": null,
    "--out": null,
    "--run-id": null,
    "--resume": null,
    "--codex-profile": null,
    "--conversation-language": null,
    "--run-resume": null,
    "--available": null,
    "--harness": null,
    "--phase": null,
    "--now": null,
    "--ledger": null,
    "--paths": null,
  },
  switches: ["--print-brief"],
  required: [],
  lastWins: ["--now", "--ledger"],
  repeat: ["--paths"],
  positionals: ["spec"],
};

/** A ledger path that `expanduser` leaves alone and that names one file for Python and Node. */
const plainLedger = (path: string): boolean =>
  !path.startsWith("~") &&
  !path.includes("\0") &&
  !["", ".", ".."].includes(path.split("/").at(-1) ?? "") &&
  !PARENT.test(path);

const LAUNCH_RULES = {
  token: () => {},
  value: (value: string, name: string): boolean => !pathFlags.has(name) || pyStrip(value) !== "",
};

export { execution as LAUNCH_EXECUTION_FLAGS, missingOptions as LAUNCH_MISSING_OPTIONS };

export const launchFlag = (flags: Flags, name: string): string | undefined => {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
};

// argparse extends --paths until the next option; expand into --paths=VALUE so parseArgsWith reads it.
function expandPaths(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? "";
    if (token === "--") {
      out.push(...argv.slice(i));
      break;
    }
    if (token !== "--paths") {
      out.push(token);
      continue;
    }
    const start = out.length;
    while (i + 1 < argv.length && !(argv[i + 1] ?? "").startsWith("-")) {
      out.push(`--paths=${argv[++i] ?? ""}`);
    }
    if (out.length === start) deferNow("launch --paths needs a path");
  }
  return out;
}

function parseClock(given: string | undefined): LaunchClock | undefined {
  if (given === undefined) return undefined;
  const stamp = flagStamp(given);
  const { ms, offsetMinutes } = stampToNow(stamp);
  return { stamp, ms, offsetMinutes };
}

export type { Flags };

export type ParsedLaunchArgs = {
  flags: Flags;
  paths: readonly string[];
  positionals: readonly string[];
  clock: LaunchClock | undefined;
  ledger: string | undefined;
};

export function parseLaunchArgs(argv: readonly string[]): ParsedLaunchArgs {
  const args = parseArgsWith(LAUNCH_RULES, LAUNCH_ARGS, expandPaths(argv));
  const ledger = launchFlag(args.flags, "--ledger");
  if (ledger !== undefined && !plainLedger(ledger)) deferNow("flag value needs argparse");
  return {
    flags: args.flags,
    paths: args.repeated.get("--paths") ?? [],
    positionals: args.positionals,
    clock: parseClock(launchFlag(args.flags, "--now")),
    ledger,
  };
}
