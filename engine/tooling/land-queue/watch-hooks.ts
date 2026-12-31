// Registers queued pull requests with the queue watch. Nothing is recorded without a thread to
// notify (no T3) or a service that runs here, and a failure never fails the queue command.
// Diagnostics go to stderr: stdout belongs to the command, which can be asked for JSON.
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import {
  addWatch,
  healthProblem,
  readWatch,
  removeWatch,
  serviceInUse,
  stateDir,
  watchPath,
  writeRecord,
  type Env,
  type Watch,
} from "../../src/queue-watch/store.ts";
import { DEFAULT_CONFIG } from "./types.ts";
import { waitForQueue, type WaitDeps } from "./wait.ts";

export type { WaitDeps };

type Hooks = {
  repo: string;
  /** Identifies the calling thread; without it nothing is registered. */
  env?: Env | undefined;
};
type Session = { dir: string; thread: string; repo: string };

function attempt<T>(pr: number, step: () => T): T | undefined {
  try {
    return step();
  } catch (error) {
    console.error(
      `warning: queue-watch did not record #${pr} (${String(error)}); action: keep cli.ts wait running for it`,
    );
    return undefined;
  }
}

function openSession(hooks: Hooks, pr: number): Session | undefined {
  const { env = {}, repo } = hooks;
  const thread = env["T3CODE_THREAD_ID"] ?? "";
  const dir = thread === "" ? undefined : stateDir(env);
  if (dir === undefined) return undefined;
  const inUse = attempt(pr, () => serviceInUse(dir, Date.now())) === true;
  return inUse ? { dir, thread, repo } : undefined;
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

/** The thread that enqueues a pull request owns its watch from then on. */
export function watchPull(hooks: Hooks, pr: number, head: string): void {
  const at = openSession(hooks, pr);
  if (at === undefined) return;
  attempt(pr, () => {
    addWatch(at.dir, newWatch(at, pr, head));
    const problem = healthProblem(at.dir, Date.now());
    if (problem !== undefined)
      console.error(
        `warning: queue-watch is unhealthy (${problem}); action: run orch queue-watch status and keep cli.ts wait running`,
      );
  });
}

/** Only the thread's own watch: whoever owns another one still has to hear that the PR left. */
export function unwatchPull(hooks: Hooks, pr: number): void {
  const at = openSession(hooks, pr);
  if (at !== undefined) attempt(pr, () => removeWatch(at.dir, at.repo, pr, at.thread));
}

/** `wait`, registering what nobody else watches and telling the service what its thread heard. */
export function watchedWait(
  args: readonly string[],
  deps: WaitDeps & Hooks,
  usage: string,
): Promise<number> {
  let session: Session | undefined;
  let opened = false;
  const open = (pr: number): Session | undefined => {
    if (!opened) session = openSession(deps, pr);
    opened = true;
    return session;
  };
  const seen = new Map<number, string>();
  /** This thread's watches, kept because the service may end one before the wait returns. */
  const own = new Map<number, Watch>();
  return waitForQueue(
    args,
    {
      ...deps,
      // GitHub just showed this head queued, so an old `--head` never displaces a newer watch.
      queued: (pr, head) => {
        const at = open(pr);
        if (at === undefined || seen.get(pr) === head) return;
        seen.set(pr, head);
        attempt(pr, () => {
          const watch = addWatch(
            at.dir,
            newWatch(at, pr, head),
            (held) => held.thread !== at.thread || held.head === head,
          );
          if (watch.thread === at.thread) own.set(pr, watch);
        });
      },
      exited: (pr, head) => {
        const at = open(pr);
        if (at === undefined) return;
        attempt(pr, () => {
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
