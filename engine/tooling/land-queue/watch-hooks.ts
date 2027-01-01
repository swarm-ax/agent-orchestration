import { lstatSync } from "node:fs";
import { join } from "node:path";

import type { ExitWatch } from "../../src/queue-watch/hook-record.ts";
import { stateDir, type Env } from "../../src/queue-watch/state-dir.ts";
import type { Watch } from "../../src/queue-watch/store.ts";
import { DEFAULT_CONFIG } from "./types.ts";
import { waitForQueue, type WaitDeps } from "./wait.ts";

type Identity = { kind: "unknown" } | { kind: "thread"; thread: string; dir: string };
type HookCaller = { repo: string; env: Env };
export type WatchedWaitDeps = Omit<WaitDeps, "notifyByService" | "starting" | "queued" | "exited"> &
  HookCaller;
type Routes = { kind: "enqueue"; head: string } | { kind: "withdraw" };
const QUEUE_LABELS = [DEFAULT_CONFIG.landLabel, DEFAULT_CONFIG.urgentLabel];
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
    labels: QUEUE_LABELS,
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
): Promise<{ result: T; delivering: boolean }> {
  let recorded = false;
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
        const registered = store.applyQueueHook(dir, change, Date.now(), revision) !== null;
        if (registered && problem !== "") warning(pr, problem);
        return registered;
      };
      try {
        recorded = apply();
      } catch (error) {
        if (!(error instanceof store.StateBusy)) throw error;
        retry = async () => {
          if ((await session(caller, withdraw)) !== undefined) recorded = apply();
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
  return { result, delivering: !withdraw && recorded && (await healthyDelivery(caller.env)) };
}

async function healthyDelivery(env: Env): Promise<boolean> {
  const dir = stateDir(env);
  if (dir === undefined) return false;
  try {
    const { inspectService } = await import("../../src/queue-watch/health.ts");
    if (inspectService(dir, Date.now()).delivery !== true) return false;
    const { callerDeliveryEnabled } = await import("../../src/queue-watch/delivery-preference.ts");
    return callerDeliveryEnabled(env);
  } catch {
    return false;
  }
}

async function registeredDelivery(
  caller: HookCaller,
  at: Awaited<ReturnType<typeof session>>,
  pulls: Parameters<NonNullable<WaitDeps["notifyByService"]>>[0],
): Promise<boolean> {
  if (at === undefined) return false;
  const { dir, thread, store } = at;
  try {
    if (stat(join(dir, "enabled"))?.isFile() !== true || !(await healthyDelivery(caller.env)))
      return false;
    return pulls.every(({ number: pr, headSha, labels }) => {
      const watch = store.readWatch(dir, { repo: caller.repo, pr });
      return (
        watch?.thread === thread &&
        watch.head === headSha &&
        watch.labels.every((label) => QUEUE_LABELS.includes(label)) &&
        labels.some((label) => watch.labels.includes(label.toLowerCase()))
      );
    });
  } catch {
    return false;
  }
}

export function watchedWait(
  args: readonly string[],
  deps: WatchedWaitDeps,
  usage: string,
): Promise<number> {
  let open: ReturnType<typeof session> | undefined;
  let initial: Awaited<ReturnType<typeof session>>;
  const seen = new Map<number, Watch>();
  const exits = new Map<number, ExitWatch>();
  return waitForQueue(
    args,
    {
      ...deps,
      notifyByService: (pulls) => registeredDelivery(deps, initial, pulls),
      starting: async (prs) => {
        try {
          initial = await session(deps, true);
        } catch {
          return;
        }
        if (initial === undefined) return;
        const { dir, thread, store } = initial;
        for (const pr of prs) {
          try {
            const watch = store.findWaitWatch(dir, { repo: deps.repo, pr, thread });
            if (watch !== undefined) exits.set(pr, watch);
          } catch {
            warning(pr, "could not read the watch");
          }
        }
      },
      queued: async (pr, head) => {
        try {
          const at = await (open ??= session(deps, false));
          if (at === undefined) return;
          const { dir, thread, store } = at;
          try {
            const wanted = register(deps.repo, pr, head, thread);
            const previous = seen.get(pr) ?? null;
            const watch = store.applyQueueHook(dir, { kind: "wait", wanted, previous }, Date.now());
            if (watch !== null) {
              seen.set(pr, watch);
              exits.set(pr, watch);
              return;
            }
          } catch (error) {
            if (!(error instanceof store.StateBusy)) throw error;
          }
          const prior = exits.get(pr);
          if (prior !== undefined && store.hasWaitDeparture(dir, prior)) exits.delete(pr);
        } catch {
          warning(pr, "could not register the watch");
        }
      },
      exited: async (pr, head, result) => {
        const watch = exits.get(pr);
        if (watch?.head !== head) return;
        try {
          const at = initial ?? (await open);
          const outcome = result === "withdrawn" || result === "ejected" ? "dequeued" : result;
          if (at !== undefined) at.store.recordWaitExit(at.dir, watch, outcome, Date.now());
        } catch {
          warning(pr, "could not record wait exit");
        }
      },
    },
    usage,
  );
}
