import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";

import { lineReader } from "./daemon-frames.ts";
import { grouped } from "./daemon-group.ts";
import { interpreter } from "./daemon-path.ts";
import { bridge } from "./dispatcher.ts";

export type DaemonBackend = "python" | "ts";

export async function workerProcess(
  stop: () => void,
  config: { delay: number; durable: boolean },
  backend: DaemonBackend = "python",
): Promise<Worker> {
  if (backend === "ts" && !config.durable) {
    const { executeRpc } = await import("./rpc-executor.ts");
    return {
      child: undefined,
      python: undefined,
      alive: () => true,
      dispatch: (line) => {
        const i = line.indexOf("\t");
        const raw = Buffer.from(line.slice(i + 1));
        return Promise.resolve(executeRpc(raw, JSON.parse(line.slice(0, i))));
      },
      close: () => undefined,
    };
  }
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
  child: import("node:child_process").ChildProcess | undefined;
  python: string | undefined;
  alive: () => boolean;
  dispatch: (line: string, batch: unknown) => Promise<string | undefined>;
  close: () => void;
};
