// #617 twin replay T3a: the report over the real calls of the last hours. It reads the Claude and
// Codex transcripts under HOME, replays each distinct call on both engines over private copies of
// the real config and state folders, and prints the report by form. Only counts and fixed words
// reach stdout and stderr; the calls' values stay in memory and in the work folder, which goes.
// Exit 0 when a form but `other` passes on real calls and none fails, 1 when one fails, none
// passes or the replay cannot run, 2 on a usage error. With `--engine-bin`, an absolute path to a
// file this user can run, the engine side is that native binary and the report says so. With
// `--chain` the copies are chained. stderr gets progress by phase every 25 calls and at the end.
import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";

import { lowerPriorityLocally } from "../../local-priority.ts";
import { defaultScratchRoot } from "../../scratch-dir.ts";
import { REFUSAL } from "./box.ts";
import { extract } from "./calls.ts";
import { replay, type ReplayOptions } from "./replay.ts";
import { exitCode, report, tally } from "./summary.ts";

const USAGE =
  "usage: node tooling/parity/twin/twin.ts [--hours N] [--scratch DIR] [--min-distinct N] [--engine-bin PATH] [--command NAME ...] [--chain]";
const TEXT = { type: "string" } as const;
const MULTI = { type: "string", multiple: true } as const;
const CHAIN = { chain: { type: "boolean" } } as const;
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

/** Whether `path` is an absolute path to a file this user can run. */
function runnable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return isAbsolute(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The flags and HOME the report runs with; none on a usage error. */
function parsed(flags: readonly string[], env: NodeJS.ProcessEnv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...flags],
      options: {
        hours: TEXT,
        scratch: TEXT,
        "min-distinct": TEXT,
        "engine-bin": TEXT,
        command: MULTI,
        ...CHAIN,
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    const code = (error as { code?: string }).code;
    const msg = error instanceof Error ? error.message : "";
    if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" && msg.includes("--command")) {
      process.stderr.write(
        "error: --command requires a non-empty command name; action: pass a valid orch.py command\n",
      );
      return "error";
    }
    return undefined;
  }
  const [hours, min] = [Number(values.hours ?? 48), Number(values["min-distinct"] ?? 1)];
  const [home, native] = [env["HOME"] ?? "", values["engine-bin"]];
  if (native !== undefined && !runnable(native)) return undefined;
  if (!(hours > 0) || !Number.isSafeInteger(min) || min < 1 || !home) return undefined;
  const selected = values.command;
  if (selected?.some((name) => name.trim() === "") === true) {
    process.stderr.write(
      "error: --command requires a non-empty command name; action: pass a valid orch.py command\n",
    );
    return "error";
  }
  const chain = values.chain === true;
  return { hours, min, home, native, chain, selected, scratch: values.scratch };
}

/** Writes a progress line to stderr every 25 calls, after a minute without one, and at `total`. */
function progress(total: number): NonNullable<ReplayOptions["progress"]> {
  let last = Date.now();
  return (done, spent, cut) => {
    if (done % 25 !== 0 && done !== total && Date.now() - last < 60_000) return;
    last = Date.now();
    const secs = (phase: keyof typeof spent) => Math.round(spent[phase] / 1000);
    process.stderr.write(
      `progress: ${done} of ${total} calls; seconds on Python ${secs("python")}, on the engine side ${secs("engine")}, on second runs ${secs("again")}, on copies and comparison ${secs("rest")}; ${cut} runs cut at the time limit or by a signal\n`,
    );
  };
}

/** The report's exit code; the report goes to stdout, its progress or one fixed line to stderr. */
export function run(flags: readonly string[], env: NodeJS.ProcessEnv, orch = ORCH): number {
  const given = parsed(flags, env);
  if (given === "error") return 2;
  if (given === undefined) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const { hours, min, home, native, chain, selected, scratch } = given;
  lowerPriorityLocally();
  const known = commands(orch);
  if (known.size === 0) {
    process.stderr.write(`${NO_COMMANDS}\n`);
    return 1;
  }
  const filter = selected === undefined ? undefined : new Set(selected);
  if (filter !== undefined) {
    const unknown = [...filter].find((name) => !known.has(name));
    if (unknown !== undefined) {
      process.stderr.write(
        `error: unknown --command ${JSON.stringify(unknown)}; action: pass a valid orch.py command\n`,
      );
      return 2;
    }
  }
  const since = Date.now() - hours * 3_600_000;
  const roots = [join(home, ".claude", "projects"), join(home, ".codex", "sessions")];
  let found, calls, rows;
  try {
    found = extract(roots, since, home);
    calls =
      filter === undefined
        ? found.calls
        : found.calls.filter(({ argv }) => filter.has(argv[0] ?? ""));
    rows = replay(calls, {
      real: {
        config: join(home, ".config", "agent-orchestration"),
        state: join(home, ".local", "state", "agent-orchestration"),
      },
      env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" },
      now: `${new Date().toISOString().slice(0, 19)}+00:00`,
      scratch: scratch ?? defaultScratchRoot(),
      orch,
      chain,
      progress: progress(calls.length),
      ...(native !== undefined && { native }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const shown =
      message === REFUSAL || message.startsWith("error: ")
        ? message
        : "the twin replay failed; action: rerun it";
    process.stderr.write(`${shown}\n`);
    return 1;
  }
  const { skipped } = found;
  const real = calls.flatMap(({ argv, count }, at) => {
    const row = rows[at];
    return row === undefined ? [] : [{ argv, count, row }];
  });
  const forms = tally({ real, generated: [], skipped }, known);
  const engine = native === undefined ? "node" : "native";
  process.stdout.write(`${report(forms, min, engine, found, chain).join("\n")}\n`);
  return exitCode(forms, min);
}

if (import.meta.main) process.exitCode = run(process.argv.slice(2), process.env);
