// `node engine/src/supervision/entry.ts tick [--plans-dir DIR] [--snapshot FILE] [--assets FILE]
// [--now ISO]`: one local tick. stdout carries one JSON envelope per line and stays empty on a
// quiet tick; notes go to stderr. Exit 0 unless the inputs are unreadable (1) or misused (2).
// `entry.ts timer ...` installs the per-user timer that runs it (see timer-cli.ts).
import { homedir } from "node:os";

import { runLocalTick, type TickOptions } from "./run.ts";
import { runTimerCli } from "./timer-cli.ts";

const USAGE = "usage: tick [--plans-dir DIR] [--snapshot FILE] [--assets FILE] [--now ISO]\n";
const FLAGS = {
  "--plans-dir": "plansDir",
  "--snapshot": "snapshot",
  "--assets": "assets",
  "--now": "now",
} as const;

type Env = Readonly<Record<string, string | undefined>>;

function parse(argv: readonly string[], env: Env): TickOptions | undefined {
  if (argv[0] !== "tick") return undefined;
  const options: TickOptions = { env, home: env.HOME ?? homedir() };
  for (let index = 1; index < argv.length; index += 2) {
    const flag = argv[index] ?? "";
    const value = argv[index + 1];
    if (!Object.hasOwn(FLAGS, flag) || value === undefined) return undefined;
    options[FLAGS[flag as keyof typeof FLAGS]] = value;
  }
  return options;
}

export function runSupervisionCli(argv: readonly string[], env: Env): number {
  if (argv[0] === "timer") return runTimerCli(argv.slice(1), env);
  const options = parse(argv, env);
  if (options === undefined) {
    process.stderr.write(USAGE);
    return 2;
  }
  const result = runLocalTick(options);
  if (result.status === "disabled") return 0;
  if (result.status === "error") {
    process.stderr.write(`error: 1 problem(s); action: ${result.action}\n`);
    return 1;
  }
  for (const note of result.notes) process.stderr.write(`note: ${note}\n`);
  if (result.status === "ok") {
    for (const envelope of result.envelopes) process.stdout.write(JSON.stringify(envelope) + "\n");
  }
  return 0;
}
