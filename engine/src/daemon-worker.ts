import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";

import { bridgeArgs } from "./bridge-script.ts";
import { lineReader, validContext } from "./daemon-frames.ts";
import { grouped } from "./daemon-group.ts";
export { daemonBackend, planLine } from "./rpc-backend.ts";

/** The caller's context. A daemon with `AO_ALLOW_PYTHON=0` extends it to code that reads the caller's. */
export function confine(context: unknown): unknown {
  if (process.env.AO_ALLOW_PYTHON !== "0" || !validContext(context)) return context ?? null;
  return { ...context, env: { ...context.env, AO_ALLOW_PYTHON: "0" } };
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
      dispatch: (line, _batch, durable = config.durable) => {
        const i = line.indexOf("\t");
        const ctx: unknown = JSON.parse(line.slice(0, i));
        return Promise.resolve(executeRpc(Buffer.from(line.slice(i + 1)), ctx, { durable }));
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
  dispatch: (line: string, batch: unknown, durable?: boolean) => Promise<string | undefined>;
  close: () => void;
};
