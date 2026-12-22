// `node engine/src/supervision/entry.ts tick [--plans-dir DIR] [--snapshot FILE] [--assets FILE]
// [--now ISO]`: one local tick, or with preferences.fleet.supervisor on, one fleet supervisor run
// over its plans dirs (`--plans-dir` narrows it to one). `supervise` runs the supervisor the same
// way, plus `--rebuild-index`. stdout carries one JSON envelope per line and stays empty on a
// quiet tick; notes go to stderr. Exit codes never flap a timer: a problem with the inputs or
// the state files is one `error: … action: …` line on stderr with exit 0; a usage error exits 2;
// an invalid AO_FLEET_SUPERVISOR and an unexpected failure (a bug) exit 1, still as one line,
// never a stack trace. The supervisor prints one `error: <dir>: <repair>` line per failing plans
// dir, exit 0. `entry.ts timer ...` installs the per-user timer that runs `tick` (see
// timer-cli.ts), and `entry.ts supervise digest ...` prints the fleet exception digest
// (digest-cli.ts), under the same one-line rule.
import { homedir } from "node:os";

import { runDigestCli } from "./digest-cli.ts";
import { runFleetTick, type FleetOptions } from "./supervise.ts";
import { runTimerCli } from "./timer-cli.ts";

const USAGE =
  "usage: tick [--plans-dir DIR] [--snapshot FILE] [--assets FILE] [--now ISO], or supervise with the same flags and [--rebuild-index]\n";
const FLAGS = {
  "--plans-dir": "plansDir",
  "--snapshot": "snapshot",
  "--assets": "assets",
  "--now": "now",
} as const;

type Env = Readonly<Record<string, string | undefined>>;

function parse(argv: readonly string[], env: Env): FleetOptions | undefined {
  if (argv[0] !== "tick" && argv[0] !== "supervise") return undefined;
  const options: FleetOptions = { env, home: env.HOME ?? homedir() };
  let index = 1;
  while (index < argv.length) {
    const flag = argv[index] ?? "";
    const value = argv[index + 1];
    if (flag === "--rebuild-index" && argv[0] === "supervise") {
      options.rebuildIndex = true;
      index += 1;
      continue;
    }
    if (!Object.hasOwn(FLAGS, flag) || value === undefined) return undefined;
    options[FLAGS[flag as keyof typeof FLAGS]] = value;
    index += 2;
  }
  return options;
}

function tickCli(argv: readonly string[], env: Env): number {
  const options = parse(argv, env);
  if (options === undefined) {
    process.stderr.write(USAGE);
    return 2;
  }
  const result = runFleetTick(options, argv[0] === "supervise" ? "supervise" : "tick");
  if (result.status === "disabled") return 0;
  if (result.status === "error") {
    process.stderr.write(`error: 1 problem(s); action: ${result.action}\n`);
    return "exit" in result ? result.exit : 0;
  }
  for (const note of result.notes) process.stderr.write(`note: ${note}\n`);
  if (result.status === "skipped") return 0;
  for (const envelope of result.envelopes) process.stdout.write(JSON.stringify(envelope) + "\n");
  const errors = result.status === "fleet" ? result.errors : [];
  for (const error of errors) process.stderr.write(`error: ${error}\n`);
  return 0;
}

/** Every failure is one stderr line: an unexpected one (a bug) exits 1, never a stack trace. */
export function runSupervisionCli(argv: readonly string[], env: Env): number {
  try {
    if (argv[0] === "supervise" && argv[1] === "digest") return runDigestCli(argv.slice(2), env);
    return argv[0] === "timer" ? runTimerCli(argv.slice(1), env) : tickCli(argv, env);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `error: 1 problem(s); action: report this supervision failure: ${reason}\n`,
    );
    return 1;
  }
}
