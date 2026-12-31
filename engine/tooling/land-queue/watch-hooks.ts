// Registers queued pull requests with the queue watch. Without a thread to notify (no T3) nothing
// is recorded, and a failure here never fails the queue command.
import { basename, join } from "node:path";

import {
  addWatch,
  healthProblem,
  readHealth,
  readWatch,
  removeWatch,
  stateDir,
  noticePath,
  writeRecord,
  watchPath,
  type Env,
} from "../../src/queue-watch/store.ts";
import { DEFAULT_CONFIG } from "./types.ts";
import { waitForQueue, type WaitDeps } from "./wait.ts";

export type { WaitDeps };

type Hooks = { env?: Env | undefined; repo: string; out: (line: string) => void };

function session({ env }: Hooks): { dir: string; thread: string } | undefined {
  const thread = env?.["T3CODE_THREAD_ID"] ?? "";
  const dir = env === undefined || thread === "" ? undefined : stateDir(env);
  return dir === undefined ? undefined : { dir, thread };
}

function attempt({ out }: Hooks, pr: number, step: () => void): void {
  try {
    step();
  } catch (error) {
    out(
      `warning: queue-watch did not record #${pr} (${String(error)}); action: keep cli.ts wait running for it`,
    );
  }
}

export function watchPull(hooks: Hooks, pr: number, head: string): void {
  const at = session(hooks);
  if (at === undefined) return;
  attempt(hooks, pr, () => {
    addWatch(at.dir, {
      repo: hooks.repo,
      pr,
      head,
      thread: at.thread,
      labels: [DEFAULT_CONFIG.landLabel, DEFAULT_CONFIG.urgentLabel],
      inspect: `node engine/tooling/land-queue/cli.ts wait ${pr}${head === "" ? "" : ` --head ${head}`}`,
      at: new Date().toISOString(),
    });
    const problem = healthProblem(readHealth(at.dir), Date.now());
    if (problem !== undefined)
      hooks.out(
        `warning: queue-watch is unhealthy (${problem}); action: run orch queue-watch status and keep cli.ts wait running`,
      );
  });
}

/** Only the thread's own watch: whoever owns another one still has to hear that the PR left. */
export function unwatchPull(hooks: Hooks, pr: number): void {
  const at = session(hooks);
  if (at !== undefined && readWatch(watchPath(at.dir, hooks.repo, pr))?.thread === at.thread)
    attempt(hooks, pr, () => removeWatch(at.dir, hooks.repo, pr));
}

/** Waiting on a pull request someone already registered for this head does not take it over. */
function watchUnlessHeld(hooks: Hooks, pr: number, head: string): void {
  const at = session(hooks);
  if (at === undefined) return;
  const held = readWatch(watchPath(at.dir, hooks.repo, pr));
  if (held === undefined || (head !== "" && held.head !== head)) watchPull(hooks, pr, head);
}

/** A `wait` that returned tells the service its thread may already know. */
function waitExited(hooks: Hooks, pr: number, head: string): void {
  const at = session(hooks);
  if (at === undefined) return;
  attempt(hooks, pr, () => {
    // Named like the notice of the same departure, which is how delivery matches the two.
    const name = basename(noticePath(at.dir, hooks.repo, pr, head));
    const path = join(at.dir, "wait-exited", name);
    writeRecord(path, { exitedAt: new Date().toISOString() });
  });
}

/** `wait`, registering each pull request it is asked about. */
export function watchedWait(
  args: readonly string[],
  deps: WaitDeps & Hooks,
  usage: string,
): Promise<number> {
  return waitForQueue(
    args,
    {
      ...deps,
      started: (pr, head) => watchUnlessHeld(deps, pr, head),
      exited: (pr, head) => waitExited(deps, pr, head),
    },
    usage,
  );
}
