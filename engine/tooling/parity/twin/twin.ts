// #617 twin replay T3a: the report over the real calls of the last hours. It reads the Claude and
// Codex transcripts under HOME, replays each distinct call on both engines over private copies of
// the real config and state folders, and prints the report by form. Only counts and fixed words
// reach stdout and stderr; the calls' values stay in memory and in the work folder, which goes.
// Exit 0 when a form but `other` passes on real calls and none fails, 1 when one fails, none
// passes or the replay cannot run, 2 on a usage error.
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

import { REFUSAL } from "./box.ts";
import { extract } from "./calls.ts";
import { replay } from "./replay.ts";
import { exitCode, report, tally } from "./summary.ts";

const USAGE =
  "usage: node tooling/parity/twin/twin.ts [--hours N] [--scratch DIR] [--min-distinct N]";
const TEXT = { type: "string" } as const;
const NO_COMMANDS =
  "the twin replay could not list orch.py's commands; action: run it where python3 runs orch.py";
const ORCH = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");

/** The commands `orch.py` takes, from argparse's refusal of one it does not; none when it lists
 *  none. Argparse refuses before any command runs, and `-B` writes no bytecode. */
function commands(orch: string): Set<string> {
  const python = "python3";
  const done = spawnSync(python, ["-I", "-B", orch, "ao-twin-no-such-command"], {
    env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
    encoding: "utf8",
  });
  return new Set(/valid values: ([a-z0-9|-]+)/u.exec(done.stderr)?.[1]?.split("|") ?? []);
}

/** The report's exit code; it writes the report to stdout and one fixed line to stderr. */
export function run(flags: readonly string[], env: NodeJS.ProcessEnv, orch = ORCH): number {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...flags],
      options: { hours: TEXT, scratch: TEXT, "min-distinct": TEXT },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    values = undefined;
  }
  const [hours, min] = [Number(values?.hours ?? 48), Number(values?.["min-distinct"] ?? 1)];
  const home = env["HOME"] ?? "";
  if (values === undefined || !(hours > 0) || !Number.isSafeInteger(min) || min < 1 || !home) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const known = commands(orch);
  if (known.size === 0) {
    process.stderr.write(`${NO_COMMANDS}\n`);
    return 1;
  }
  const since = Date.now() - hours * 3_600_000;
  const roots = [join(home, ".claude", "projects"), join(home, ".codex", "sessions")];
  let found, rows;
  try {
    found = extract(roots, since, home);
    rows = replay(found.calls, {
      real: {
        config: join(home, ".config", "agent-orchestration"),
        state: join(home, ".local", "state", "agent-orchestration"),
      },
      env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" },
      now: `${new Date().toISOString().slice(0, 19)}+00:00`,
      scratch: values.scratch ?? tmpdir(),
      orch,
    });
  } catch (error) {
    const refused = error instanceof Error && error.message === REFUSAL;
    process.stderr.write(`${refused ? REFUSAL : "the twin replay failed; action: rerun it"}\n`);
    return 1;
  }
  const { calls, skipped, unreadable } = found;
  const real = calls.flatMap(({ argv, count }, at) => {
    const row = rows[at];
    return row === undefined ? [] : [{ argv, count, row }];
  });
  const forms = tally({ real, generated: [], skipped }, known);
  process.stdout.write(`${report(forms, min, "node", unreadable).join("\n")}\n`);
  return exitCode(forms, min);
}

if (import.meta.main) process.exitCode = run(process.argv.slice(2), process.env);
