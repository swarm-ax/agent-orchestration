import process from "node:process";
import { parseArgs } from "node:util";

import { USAGE } from "./cli.ts";
import { serve } from "./daemon.ts";
import { dropTokens, ghTransport } from "./github.ts";
import { assertIsolatedTestState } from "./state-dir.ts";
import { stateDir, type Env } from "./store.ts";

async function serviceExitCode(args: string[], env: Env): Promise<number> {
  dropTokens();
  try {
    const { values } = parseArgs({
      args,
      options: {
        once: { type: "boolean" },
        interval: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help === true) {
      console.log(USAGE);
      return 0;
    }
    const dir = stateDir(env);
    if (dir === undefined)
      throw new Error("action: set HOME or XDG_STATE_HOME to an absolute path");
    assertIsolatedTestState(dir, env);
    const seconds = Number(values.interval ?? "30");
    if (!Number.isInteger(seconds) || seconds < 5 || seconds > 120)
      throw new Error("action: pass --interval as whole seconds from 5 to 120");
    return await serve(dir, ghTransport(env), seconds * 1000, values.once === true, env);
  } catch (error) {
    console.error(
      `error: ${error instanceof Error ? error.message : "queue-watch could not run"}; action: run orch queue-watch status`,
    );
    return 2;
  }
}

export async function exitQueueWatchService(args: string[], env: Env): Promise<never> {
  // An exited gh wrapper may leave a descendant holding the pipe after our work is done.
  process.exit(await serviceExitCode(args, env));
}
