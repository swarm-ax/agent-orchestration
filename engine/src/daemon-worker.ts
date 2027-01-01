import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";

import { bridgeArgs } from "./bridge-script.ts";
import { lineReader } from "./daemon-frames.ts";
import { grouped } from "./daemon-group.ts";
import { isCheckoutRoot, selfEntry } from "./self-entry.ts";
import { skillFile } from "./skill-dir.ts";
export { daemonBackend, permitsLine } from "./rpc-backend.ts";

/** Code paths watched for freshness: checkout `src/`, or the bundle and `SKILL.md` when installed. */
export function sourceWatchPaths(engineRoot: string): string[] {
  return isCheckoutRoot(engineRoot) ? [engineRoot + "/src"] : [selfEntry(), skillFile("SKILL.md")];
}

export async function workerProcess(
  stop: () => void,
  config: { delay: number; durable: boolean },
  backend: "python" | "ts",
  python = "python3",
): Promise<Worker> {
  if (backend === "ts") {
    const { executeRpc } = await import("./rpc-executor.ts");
    return {
      alive: () => true,
      dispatch: (line) => {
        const i = line.indexOf("\t");
        const ctx: unknown = JSON.parse(line.slice(0, i));
        return Promise.resolve(
          executeRpc(Buffer.from(line.slice(i + 1)), ctx, { durable: config.durable }),
        );
      },
      close: () => undefined,
    };
  }
  const child = spawn(
    python,
    [...bridgeArgs(), "--serve", ...(config.durable ? ["--durable"] : [])],
    {
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const lines = lineReader(child.stdout);
  child.stdin.on("error", () => child.kill());
  child.once("exit", stop);
  child.once("error", stop);
  const worker = grouped(config, async (line) => {
    child.stdin.write(line + "\n");
    const reply = await lines.next();
    if (reply === undefined) throw new Error("Dispatcher stopped");
    return reply;
  });
  return {
    child,
    alive() {
      return child.pid !== undefined && child.exitCode === null && child.signalCode === null;
    },
    dispatch: worker.dispatch,
    close() {
      worker.flush();
      child.stdin.end();
    },
  };
}
type Worker = {
  child?: import("node:child_process").ChildProcess;
  alive: () => boolean;
  dispatch: (line: string, batch: unknown) => Promise<string | undefined>;
  close: () => void;
};
