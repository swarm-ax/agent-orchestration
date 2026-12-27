import { exitStatus, superviseCommand } from "../src/lifecycle-supervisor.ts";
import { lowerPriorityLocally, withVerifySlot } from "./local-priority.ts";
import { scratchChildEnv } from "./scratch-root.ts";

async function runTool(command: string, args: readonly string[]): Promise<number> {
  let child: ReturnType<typeof superviseCommand> | undefined;
  const forward = (signal: NodeJS.Signals) => child?.cancel(signal);
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) process.on(signal, forward);
  child = superviseCommand(command, args, { env: scratchChildEnv() });
  try {
    const result = await child.done;
    if (result.error !== null) process.stderr.write(`[run-tool] ${result.error}\n`);
    return exitStatus(result);
  } finally {
    for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) process.off(signal, forward);
  }
}

if (import.meta.main) {
  const raw = process.argv.slice(2);
  const [command, ...args] = raw[0] === "--" ? raw.slice(1) : raw;
  if (command === undefined || command === "") {
    process.stderr.write("usage: node tooling/run-tool.ts [--] <command> [args...]\n");
    process.exitCode = 2;
  } else {
    lowerPriorityLocally();
    process.exitCode = await withVerifySlot("verify", () => runTool(command, args));
  }
}
