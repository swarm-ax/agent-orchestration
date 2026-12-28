import { spawnSync } from "node:child_process";
import process from "node:process";

import { bridge } from "../src/dispatcher.ts";
import { exitStatus } from "../src/exit-status.ts";
import { prepareBridgeArgv } from "../src/slice-router/bridge-discovery.ts";
import { runNodePorted } from "../src/slice-router/wire-node.ts";
import type { Follow, WireOptions } from "../src/slice-router/wire.ts";
import {
  CLI_ENTRY,
  killedFor,
  readsStdin,
  runsInProcess,
  type CliCall,
} from "./in-process-eligibility.ts";
import { isolated, type Sink } from "./in-process-isolation.ts";

export { CLI_ENTRY, runsInProcess };

export interface CliResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface PortedResult {
  readonly status: number | undefined;
  readonly stdout: string;
  readonly stderr: string;
}

class NoPython extends Error {}

function python(argv: readonly string[]) {
  const done = spawnSync("python3", ["-I", bridge, "--cli", ...argv], {
    env: process.env,
    input: "",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (done.error !== undefined) throw new NoPython(done.error.message);
  const code = exitStatus(done.status, done.signal);
  return { code, stdout: done.stdout, stderr: done.stderr };
}

function printed(argv: readonly string[], sink: Sink): number {
  const done = python(argv);
  sink.stdout += done.stdout.toString("utf8");
  sink.stderr += done.stderr.toString("utf8");
  return done.code;
}

function options(sink: Sink): Partial<WireOptions> {
  const stderr = (text: string): void => {
    sink.stderr += text;
  };
  const round: Follow = async (argv, ctx, prefix) => {
    const { followRound } = await import("../src/commands/review/follow-round.ts");
    return followRound(argv, ctx, (all) =>
      Promise.resolve(printed([...(prefix ?? []), ...all], sink)),
    );
  };
  return {
    stdout: (text) => {
      sink.stdout += text;
    },
    stderr,
    python,
    follow: new Map([["review-round", round]]),
  };
}

async function portedCall(args: readonly string[], sink: Sink): Promise<number> {
  const argv = [...args];
  const more = options(sink);
  const selectCapture = argv[0] === "select" ? {} : undefined;
  const done = await runNodePorted(argv, { ...more, selectCapture });
  if (done !== undefined) return done;
  const prepared = prepareBridgeArgv(argv, {
    selectCapture,
    stdout: more.stdout,
    stderr: more.stderr,
  });
  if (prepared.status === "exit") return prepared.code;
  const code = printed(prepared.argv, sink);
  if (code === 0) {
    try {
      prepared.afterSuccess?.();
    } catch {
      return code;
    }
  }
  return code;
}

function subprocess(args: readonly string[], call: CliCall): CliResult {
  const done = spawnSync(process.execPath, [call.entry ?? CLI_ENTRY, ...args], {
    cwd: call.cwd,
    env: call.env,
    input: call.input,
    encoding: "utf8",
  });
  return { status: done.status, stdout: done.stdout, stderr: done.stderr };
}

export async function runCliInProcess(
  args: readonly string[],
  call: CliCall = {},
): Promise<CliResult> {
  if (!runsInProcess(args, call)) return subprocess(args, call);
  try {
    return await isolated(call, async (sink) => {
      const status = await portedCall(args, sink);
      return { status, stdout: sink.stdout, stderr: sink.stderr };
    });
  } catch (error) {
    if (error instanceof NoPython) return subprocess(args, call);
    throw error;
  }
}

function portedSubprocess(
  args: readonly string[],
  call: Pick<CliCall, "cwd" | "env">,
): PortedResult {
  const wire = new URL("../src/slice-router/wire-node.ts", import.meta.url);
  const script = `import { runNodePorted } from ${JSON.stringify(wire.href)};
process.exitCode = (await runNodePorted(${JSON.stringify(args)}, { follow: new Map() })) ?? 97;`;
  const done = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    cwd: call.cwd,
    env: call.env,
    encoding: "utf8",
  });
  const status = done.status === null || done.status === 97 ? undefined : done.status;
  return { status, stdout: done.stdout, stderr: done.stderr };
}

export function runPortedInProcess(
  args: readonly string[],
  call: Pick<CliCall, "cwd" | "env">,
): Promise<PortedResult> {
  if (killedFor(call.env ?? process.env) || args.some(readsStdin))
    return Promise.resolve(portedSubprocess(args, call));
  return isolated(call, async (sink) => {
    const status = await runNodePorted([...args], { ...options(sink), follow: new Map() });
    return { status, stdout: sink.stdout, stderr: sink.stderr };
  });
}
