// Registers queued pull requests with the queue watch. Nothing is recorded without a thread to
// notify (no T3) or a service that runs here, and a failure never fails or delays the queue command.
// Diagnostics go to stderr: stdout belongs to the command, which can be asked for JSON.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { enabledPath, stateDir, type Env } from "../../src/queue-watch/state-dir.ts";
import type { Watch } from "../../src/queue-watch/store.ts";
import { DEFAULT_CONFIG } from "./types.ts";
import { waitForQueue, type WaitDeps } from "./wait.ts";

export type { WaitDeps };

type Hooks = {
  repo: string;
  /** Identifies the calling thread; without it nothing is registered. */
  env?: Env | undefined;
};
type Store = typeof import("../../src/queue-watch/store.ts");
type Session = { store: Store; dir: string; thread: string; repo: string };

const KEEP_WAITING = "keep cli.ts wait running for it";

const warnUnrecorded = (pr: number, error: unknown, action = KEEP_WAITING): void =>
  console.error(`warning: queue-watch did not record #${pr} (${String(error)}); action: ${action}`);

type Attempt = { last?: boolean; action?: string };

/** False only when another process holds the state: trying again later can work. */
function attempt(at: Session, pr: number, step: () => void, how: Attempt = {}): boolean {
  try {
    step();
  } catch (error) {
    if (error instanceof at.store.StateBusy && how.last !== true) return false;
    warnUnrecorded(pr, error, how.action);
  }
  return true;
}

/**
 * Loads the store, and with it SQLite, only on a host where the service has been. "in-use" asks for a
 * service that reads what is registered now.
 */
async function openSession(
  hooks: Hooks,
  pr: number,
  only: "in-use" | "any",
): Promise<Session | undefined> {
  const { env = {}, repo } = hooks;
  const thread = env["T3CODE_THREAD_ID"] ?? "";
  const dir = thread === "" ? undefined : stateDir(env);
  if (dir === undefined || !existsSync(dir)) return undefined;
  try {
    const store = await import("../../src/queue-watch/store.ts");
    return only === "any" || store.serviceInUse(dir) ? { store, dir, thread, repo } : undefined;
  } catch (error) {
    if (existsSync(enabledPath(dir))) warnUnrecorded(pr, error);
    return undefined;
  }
}

function newWatch(at: Session, pr: number, head: string): Watch {
  return {
    id: randomUUID(),
    repo: at.repo,
    pr,
    head,
    thread: at.thread,
    labels: [DEFAULT_CONFIG.landLabel, DEFAULT_CONFIG.urgentLabel],
    inspect: `node engine/tooling/land-queue/cli.ts wait ${pr} --head ${head}`,
  };
}

/** Changes a watch before `work`, or after it when the state was busy; it never waits for it. */
async function around<T>(
  at: Session | undefined,
  pr: number,
  step: (at: Session) => void,
  work: () => Promise<T>,
  action?: string,
): Promise<T> {
  const how = action === undefined ? {} : { action };
  const done = at === undefined || attempt(at, pr, () => step(at), how);
  const result = await work();
  if (!done) attempt(at, pr, () => step(at), { ...how, last: true });
  return result;
}

/** The thread that enqueues a pull request owns its watch from then on. */
export async function watchPull<T>(
  hooks: Hooks,
  pr: number,
  head: string,
  wake: () => Promise<T>,
): Promise<T> {
  const register = (at: Session): void => {
    const { store, dir } = at;
    store.addWatch(dir, newWatch(at, pr, head), undefined, 0);
    const idle = store.serviceRunning(dir) ? undefined : "it is enabled but does not run";
    const problem = store.healthProblem(dir, Date.now()) ?? idle;
    if (problem !== undefined)
      console.error(
        `warning: queue-watch is unhealthy (${problem}); action: run orch queue-watch status and keep cli.ts wait running`,
      );
  };
  return around(await openSession(hooks, pr, "in-use"), pr, register, wake);
}

/** Only the thread's own watch: whoever owns another one still has to hear that the PR left. */
export async function unwatchPull<T>(hooks: Hooks, pr: number, wake: () => Promise<T>): Promise<T> {
  const drop = ({ store, dir, repo, thread }: Session): void =>
    store.removeWatch(dir, repo, pr, thread, 0);
  const action = `run orch queue-watch remove ${pr} --repo ${hooks.repo}`;
  return around(await openSession(hooks, pr, "any"), pr, drop, wake, action);
}

/** `wait`, registering what nobody else watches and telling the service what its thread heard. */
export function watchedWait(
  args: readonly string[],
  deps: WaitDeps & Hooks,
  usage: string,
): Promise<number> {
  let session: Promise<Session | undefined> | undefined;
  const open = (pr: number) => (session ??= openSession(deps, pr, "in-use"));
  const seen = new Map<number, string>();
  /** This thread's watches, kept because the service may end one before the wait returns. */
  const own = new Map<number, Watch>();
  return waitForQueue(
    args,
    {
      ...deps,
      queued: async (pr, head) => {
        const at = await open(pr);
        if (at === undefined || seen.get(pr) === head) return;
        const registered = attempt(at, pr, () => {
          const watch = at.store.addWatch(
            at.dir,
            newWatch(at, pr, head),
            (held) => held.thread !== at.thread || held.head === head,
            0,
          );
          if (watch.thread === at.thread) own.set(pr, watch);
        });
        // Otherwise the next check of this wait tries again.
        if (registered) seen.set(pr, head);
      },
      exited: async (pr, head) => {
        const at = await open(pr);
        if (at === undefined) return;
        const { readWatch, watchPath, writeRecord } = at.store;
        attempt(at, pr, () => {
          const watch = own.get(pr) ?? readWatch(watchPath(at.dir, at.repo, pr));
          // Another thread or another head was not told by this wait.
          if (watch?.thread !== at.thread || watch.head !== head) return;
          const exitedAt = new Date().toISOString();
          writeRecord(join(at.dir, "wait-exited", `${watch.id}.json`), { ...watch, exitedAt });
        });
      },
    },
    usage,
  );
}
