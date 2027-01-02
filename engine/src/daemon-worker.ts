import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { readFileSync, realpathSync, statSync, watch } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { activeBridge, bridgeArgs, hasBridge } from "./bridge-script.ts";
import { lineReader, validContext } from "./daemon-frames.ts";
import { grouped } from "./daemon-group.ts";
import { buildId, fileId, loadedSkill, skillState } from "./daemon-identity.ts";
import { isCheckoutRoot, selfEntry } from "./self-entry.ts";
import { skillFile } from "./skill-dir.ts";
export { activeBridge, hasBridge };
export { daemonBackend, planLine, type CallPlan, type CallerDurability } from "./rpc-backend.ts";

/** The caller's context, with relative global assets canonicalized and daemon `AO_ALLOW_PYTHON=0` propagated. */
export function confine(context: unknown, callerAssets?: string): unknown {
  if (!validContext(context)) return context ?? null;
  let env = context.env;
  const raw = env.AGENT_ORCHESTRATION_ASSETS;
  if (typeof raw === "string" && raw !== "" && !isAbsolute(raw) && callerAssets !== undefined)
    if (isAbsolute(callerAssets)) env = { ...env, AGENT_ORCHESTRATION_ASSETS: callerAssets };
  if (process.env.AO_ALLOW_PYTHON === "0") env = { ...env, AO_ALLOW_PYTHON: "0" };
  return env === context.env ? context : { ...context, env };
}

export type BundleState = {
  entryPath: string;
  entryId: string;
  skillPath: string;
  skillId: string | undefined;
  watchDirs: string[];
};

export const isEloop = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "ELOOP";

const eloopError = (path: string, cause: unknown): NodeJS.ErrnoException =>
  Object.assign(
    new Error(
      `Symlink cycle at ${JSON.stringify(path)}; action: replace the cyclic symlink at ${JSON.stringify(path)} with a real path and restart daemon --foreground`,
      { cause },
    ),
    { code: "ELOOP", path },
  );

/**
 * Canonical path + dev/ino/size/mtimeNs identity without ctime (chmod-invariant), or undefined for
 * an unreadable path. A link cycle throws.
 */
export function fileIdentity(path: string): string | undefined {
  try {
    return fileId(path);
  } catch (error) {
    if (isEloop(error)) throw eloopError(path, error);
    return undefined;
  }
}

export function checkSkillCycle(): string {
  const dir = process.env.AO_SKILL_DIR;
  if (dir !== undefined && isAbsolute(dir))
    for (const target of [dir, join(dir, "SKILL.md")])
      try {
        statSync(target);
      } catch (error) {
        if (isEloop(error)) throw eloopError(target, error);
        break;
      }
  return skillFile("SKILL.md");
}

const realOf = (id: string): string => id.slice(0, id.indexOf("\0"));
const touched = (id: string | undefined): boolean =>
  id !== undefined && Number(id.slice(id.lastIndexOf(":") + 1)) / 1e6 >= performance.timeOrigin;

/** Takes each identity first, then checks that the file still holds what this process loaded. */
export function captureBundle(engineRoot: string): BundleState | { stale: string } | undefined {
  if (isCheckoutRoot(engineRoot)) return undefined;
  const skillPath = checkSkillCycle();
  const loaded = selfEntry();
  const loadedReal = realpathSync(loaded);
  const invoked = process.argv[1];
  const entryPath = invoked !== undefined && invoked !== "" ? resolve(invoked) : loaded;
  const entryId = fileIdentity(entryPath);
  if (
    entryId === undefined ||
    realOf(entryId) !== loadedReal ||
    touched(entryId) ||
    !readFileSync(loadedReal).includes(buildId())
  )
    return { stale: entryPath };
  const skillId = fileIdentity(skillPath);
  if (touched(skillId) || skillState() !== loadedSkill()) return { stale: skillPath };
  const tracked = [entryPath, loadedReal];
  if (skillId !== undefined) tracked.push(skillPath, realOf(skillId));
  return {
    entryPath,
    entryId,
    skillPath,
    skillId,
    watchDirs: [...new Set(tracked.map((p) => dirname(p)))],
  };
}

export function watchBundle(
  signal: AbortSignal,
  stop: () => void,
  bundle: BundleState,
  currentEngine: () => boolean,
  onFailure: (path: string, error: unknown) => Error,
): void {
  const opened: ReturnType<typeof watch>[] = [];
  for (const dir of bundle.watchDirs)
    try {
      const w = watch(dir, { recursive: false }, () => {
        currentEngine();
      });
      opened.push(w);
      w.on("error", (error) => {
        if (!signal.aborted) {
          console.error(onFailure(dir, error).message);
          stop();
        }
      });
    } catch (error) {
      for (const w of opened) w.close();
      throw onFailure(dir, error);
    }
  signal.addEventListener("abort", () => opened.forEach((w) => w.close()), { once: true });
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
