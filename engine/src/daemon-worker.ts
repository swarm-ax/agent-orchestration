import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { isAbsolute, resolve } from "node:path";

import { bridgeArgs } from "./bridge-script.ts";
import { lineReader, validContext } from "./daemon-frames.ts";
import { grouped } from "./daemon-group.ts";
import { interpreterAt, type Interpreter } from "./daemon-path.ts";
export { withoutSettingsCache } from "./daemon-settings.ts";
export { daemonBackend, planLine, PYTHON_MISSING, type CallerDurability } from "./rpc-backend.ts";

/** Whether this daemon may spawn or use Python under the current environment and interpreter identity. */
export function canUsePython(
  recorded: Interpreter | undefined,
  backend: "python" | "ts",
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    env.AO_ALLOW_PYTHON !== "0" &&
    (recorded === undefined
      ? backend === "python"
      : interpreterAt(recorded.path)?.id === recorded.id)
  );
}

/** The caller's context, with relative global assets canonicalized and daemon `AO_ALLOW_PYTHON=0` propagated. */
export function confine(context: unknown, callerAssets?: string, callerCwd?: string): unknown {
  if (!validContext(context)) return context ?? null;
  let env = context.env;
  const raw = env.AGENT_ORCHESTRATION_ASSETS;
  if (typeof raw === "string" && raw !== "" && !isAbsolute(raw)) {
    const abs =
      callerAssets !== undefined && isAbsolute(callerAssets)
        ? callerAssets
        : callerCwd !== undefined
          ? resolve(callerCwd, raw)
          : undefined;
    if (abs !== undefined) env = { ...env, AGENT_ORCHESTRATION_ASSETS: abs };
  }
  if (process.env.AO_ALLOW_PYTHON === "0") env = { ...env, AO_ALLOW_PYTHON: "0" };
  return env === context.env ? context : { ...context, env };
}

export async function workerProcess(
  stop: () => void,
  config: { delay: number; durable: boolean },
  backend: "python" | "ts",
  python = "python3",
): Promise<Worker> {
  if (backend === "ts") {
    const { executeRpc } = await import("./rpc-executor.ts");
    const run = (line: string, options: { durable?: boolean; judge?: boolean }) => {
      const i = line.indexOf("\t");
      const ctx: unknown = JSON.parse(line.slice(0, i));
      return executeRpc(Buffer.from(line.slice(i + 1)), ctx, options);
    };
    return {
      alive: () => true,
      admits: (line) => run(line, { judge: true }) !== undefined,
      dispatch: (line, _batch, durable = config.durable) => Promise.resolve(run(line, { durable })),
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
  /** Whether the in-process executor takes this line, judged without running it. */
  admits?: (line: string) => boolean;
  dispatch: (line: string, batch: unknown, durable?: boolean) => Promise<string | undefined>;
  close: () => void;
};
