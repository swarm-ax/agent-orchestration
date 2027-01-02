import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { bridgeArgs } from "./bridge-script.ts";
import { lineReader } from "./daemon-frames.ts";
import { grouped } from "./daemon-group.ts";
import { isCheckoutRoot, selfEntry } from "./self-entry.ts";
import { skillFile } from "./skill-dir.ts";
export { daemonBackend, permitsLine } from "./rpc-backend.ts";

type SymlinkHop = {
  readonly linkPath: string;
  readonly parent: string;
  readonly name: string;
};

type ResolvedChain = {
  readonly resolved: string;
  readonly hops: readonly SymlinkHop[];
};

const MAX_SYMLINK_HOPS = 40;

function entryWatchPath(): string {
  const entry = selfEntry();
  const invoked = process.argv[1];
  if (invoked !== undefined && invoked !== "" && invoked !== entry) {
    try {
      const candidate = resolve(invoked);
      if (realpathSync(candidate) === realpathSync(entry)) return candidate;
    } catch {
      /* Fall back to selfEntry(). */
    }
  }
  return entry;
}

function skillWatchPath(): string {
  const configured = process.env.AO_SKILL_DIR;
  if (configured !== undefined && configured.startsWith("/")) {
    let dir = configured;
    while (dir.length > 1 && dir.endsWith("/")) dir = dir.slice(0, -1);
    const direct = dir + "/SKILL.md";
    if (lstatSync(direct, { throwIfNoEntry: false }) !== undefined) return direct;
  }
  return skillFile("SKILL.md");
}

/** Code paths watched for freshness: checkout `src/`, or the bundle and `SKILL.md` when installed. */
export function sourceWatchPaths(engineRoot: string): string[] {
  return isCheckoutRoot(engineRoot) ? [engineRoot + "/src"] : [entryWatchPath(), skillWatchPath()];
}

function symlinkCycleError(path: string): NodeJS.ErrnoException {
  const error = new Error(
    `Symlink cycle at ${JSON.stringify(path)}; action: replace the cyclic symlink at ${JSON.stringify(path)} with a real path and restart daemon --foreground`,
  ) as NodeJS.ErrnoException;
  error.code = "ELOOP";
  error.path = path;
  return error;
}

/**
 * Resolve `input` component by component, returning the canonical target path and every symlink
 * component traversed. Throws an actionable `ELOOP` naming the cyclic symlink on any cycle.
 */
export function resolveChain(input: string): ResolvedChain {
  let current = "/";
  const queue: (string | { endLink: string })[] = input.split("/").filter((part) => part !== "");
  const hops: SymlinkHop[] = [];
  const seenHop = new Set<string>();
  const active = new Set<string>();
  let expansions = 0;

  while (queue.length > 0) {
    const item = queue.shift();
    if (item === undefined) break;
    if (typeof item !== "string") {
      active.delete(item.endLink);
      continue;
    }
    if (item === ".") continue;
    if (item === "..") {
      const slash = current.lastIndexOf("/");
      current = slash > 0 ? current.slice(0, slash) : "/";
      continue;
    }
    const candidate = current === "/" ? "/" + item : current + "/" + item;
    const info = lstatSync(candidate, { throwIfNoEntry: false });
    if (info !== undefined && info.isSymbolicLink()) {
      if (active.has(candidate) || expansions >= MAX_SYMLINK_HOPS)
        throw symlinkCycleError(candidate);
      expansions += 1;
      if (!seenHop.has(candidate)) {
        seenHop.add(candidate);
        hops.push({ linkPath: candidate, parent: current, name: item });
      }
      const target = readlinkSync(candidate);
      const parts = target.split("/").filter((part) => part !== "");
      active.add(candidate);
      queue.unshift(...parts, { endLink: candidate });
      if (target.startsWith("/")) current = "/";
      continue;
    }
    current = candidate;
  }
  return { resolved: current, hops };
}

/** Fingerprint a watched path, following the full symlink chain when `fullChain` or symlinked. */
export function stamp(path: string, fullChain = false): string | undefined {
  const link = lstatSync(path, { throwIfNoEntry: false });
  if (link === undefined) return undefined;
  const head = `${link.ino}:${link.size}:${link.mtimeMs}`;
  if (!fullChain && !link.isSymbolicLink()) return head;
  try {
    const chain = resolveChain(path);
    const target = statSync(chain.resolved, { throwIfNoEntry: false });
    const tail =
      target === undefined ? "missing" : `${target.ino}:${target.size}:${target.mtimeMs}`;
    if (chain.hops.length === 0) return head;
    const hopStamps = chain.hops
      .map((hop) => {
        const info = lstatSync(hop.linkPath, { throwIfNoEntry: false });
        return info === undefined
          ? `${hop.linkPath}=missing`
          : `${hop.linkPath}=${info.ino}:${info.size}:${info.mtimeMs}`;
      })
      .join(",");
    return `${chain.resolved}|${tail}|${hopStamps}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") return `${head}|eloop`;
    return undefined;
  }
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
