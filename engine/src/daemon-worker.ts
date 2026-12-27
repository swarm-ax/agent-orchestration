import { spawn } from "node:child_process";

import { lineReader } from "./daemon-frames.ts";
import { grouped } from "./daemon-group.ts";
import { interpreter } from "./daemon-path.ts";
import { bridge } from "./dispatcher.ts";

export async function workerProcess(
  stop: () => void,
  config: { delay: number; durable: boolean },
  ts: boolean,
): Promise<Worker> {
  if (!ts || config.durable) return pythonWorker(stop, config);
  const { executeRpc } = await import("./rpc-executor.ts");
  return {
    pid: process.pid,
    child: undefined,
    python: undefined,
    alive: () => true,
    dispatch: (line) => {
      const tab = line.indexOf("\t");
      return Promise.resolve(
        executeRpc(Buffer.from(line.slice(tab + 1)), JSON.parse(line.slice(0, tab))),
      );
    },
    close: () => undefined,
  };
}

function pythonWorker(stop: () => void, config: { delay: number; durable: boolean }): Worker {
  const python = interpreter();
  const child = spawn(
    python?.path ?? "python3",
    ["-I", bridge, "--serve", ...(config.durable ? ["--durable"] : [])],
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
    pid: child.pid,
    child,
    python: python?.id,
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
  pid: number | undefined;
  child: import("node:child_process").ChildProcess | undefined;
  python: string | undefined;
  alive: () => boolean;
  dispatch: (line: string, batch: unknown) => Promise<string | undefined>;
  close: () => void;
};
