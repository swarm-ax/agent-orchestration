import { lstatSync } from "node:fs";
import { join } from "node:path";

import { stateDir, type Env } from "../../src/queue-watch/state-dir.ts";
import type { Watch } from "../../src/queue-watch/store.ts";
import { DEFAULT_CONFIG } from "./types.ts";
import { waitForQueue, type WaitDeps } from "./wait.ts";

type Identity = { kind: "unknown" } | { kind: "thread"; thread: string; dir: string };
type HookCaller = { repo: string; env: Env };
export type WatchedWaitDeps = Omit<WaitDeps, "queued" | "exited"> & HookCaller;
type Routes = { kind: "enqueue"; head: string } | { kind: "withdraw" };
const REGISTER_ACTION = "run orch queue-watch status and keep cli.ts wait running";
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

function identify(env: Env): Identity {
  const thread = env["T3CODE_THREAD_ID"] ?? "";
  const dir = stateDir(env);
  return thread.trim() === "" || dir === undefined
    ? { kind: "unknown" }
    : { kind: "thread", thread, dir };
}

function register(repo: string, pr: number, head: string, thread: string) {
  return {
    repo,
    pr,
    head,
    thread,
    labels: [DEFAULT_CONFIG.landLabel, DEFAULT_CONFIG.urgentLabel],
    inspect: `node engine/tooling/land-queue/cli.ts wait ${pr} --head ${head}`,
  };
}

const warning = (pr: number, message: string, action = REGISTER_ACTION) =>
  console.error(`warning: queue-watch #${pr} ${message}; action: ${action}`);

async function session({ env }: HookCaller, withdraw: boolean) {
  const caller = identify(env);
  if (caller.kind === "unknown") return undefined;
  const { dir, thread } = caller;
  if (withdraw) {
    if (stat(join(dir, "watches"))?.isDirectory() !== true) return undefined;
    return {
      dir,
      thread,
      store: await import("../../src/queue-watch/hook-record.ts"),
      problem: "",
    };
  }
  if (
    ![join(dir, "enabled"), join(dir, "service.lock")].some((path) => stat(path)?.isFile() === true)
  )
    return undefined;
  const { inspectService } = await import("../../src/queue-watch/health.ts");
  const { active, status } = inspectService(dir, Date.now());
  if (!active) return undefined;
  return {
    dir,
    thread,
    store: await import("../../src/queue-watch/hook-record.ts"),
    problem: status === "running" ? "" : status,
  };
}

/** Do the normal wake even if the hook cannot record anything. Only contention earns a retry. */
export async function changeAroundWake<T>(
  caller: HookCaller,
  pr: number,
  route: Routes,
  wake: () => Promise<T>,
): Promise<T> {
  let retry: (() => Promise<void>) | undefined;
  const withdraw = route.kind === "withdraw";
  const action = withdraw
    ? "run orch queue-watch status and check the watch owner"
    : REGISTER_ACTION;
  try {
    const at = await session(caller, withdraw);
    if (at !== undefined) {
      const { dir, thread, store, problem } = at;
      const { repo } = caller;
      const change = withdraw
        ? { kind: route.kind, wanted: { repo, pr, thread } }
        : { kind: route.kind, wanted: register(repo, pr, route.head, thread) };
      const revision = store.hookRevision(store.recordPath(dir, repo, pr));
      const apply = () => {
        if (store.applyQueueHook(dir, change, Date.now(), revision) !== null && problem !== "")
          warning(pr, problem);
      };
      try {
        apply();
      } catch (error) {
        if (!(error instanceof store.StateBusy)) throw error;
        retry = async () => {
          if ((await session(caller, withdraw)) !== undefined) apply();
        };
      }
    }
  } catch {
    warning(pr, "could not update watch state", action);
  }
  const result = await wake();
  try {
    await retry?.();
  } catch {
    warning(pr, "could not update watch state after wake", action);
  }
  return result;
}

export function watchedWait(
  args: readonly string[],
  deps: WatchedWaitDeps,
  usage: string,
): Promise<number> {
  let open: ReturnType<typeof session> | undefined;
  const seen = new Map<number, { head: string; watch: Watch | null }>();
  return waitForQueue(
    args,
    {
      ...deps,
      queued: async (pr, head) => {
        if (seen.get(pr)?.head === head) return;
        try {
          const at = await (open ??= session(deps, false));
          if (at === undefined) return;
          const { dir, thread, store } = at;
          try {
            const wanted = register(deps.repo, pr, head, thread);
            const watch = store.applyQueueHook(dir, { kind: "wait", wanted }, Date.now());
            seen.set(pr, { head, watch });
          } catch (error) {
            if (!(error instanceof store.StateBusy)) throw error;
          }
        } catch {
          seen.set(pr, { head, watch: null });
          warning(pr, "could not register the watch");
        }
      },
      exited: async (pr, head) => {
        const watch = seen.get(pr)?.watch;
        if (watch === null || watch === undefined || watch.head !== head) return;
        try {
          const at = await open;
          if (at !== undefined) at.store.recordWaitExit(at.dir, watch, Date.now());
        } catch {
          warning(pr, "could not record wait exit");
        }
      },
    },
    usage,
  );
}
