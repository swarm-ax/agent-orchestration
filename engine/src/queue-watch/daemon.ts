import { mkdirSync, watch } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

import { parseSkillVersion } from "../daemon-identity.ts";
import { skillFile } from "../skill-dir.ts";
import { createCheck, requestState } from "./check.ts";
import type { Transport } from "./github.ts";
import { healthWriter, HEARTBEAT, invalidateDeliveryHealth, serviceLock } from "./health.ts";
import { deliveryCycle, deliveryAvailable } from "./service-delivery.ts";
import { tryLock, type Env } from "./store.ts";

const GAP = 1000;
const RELOAD = "skill version changed";
function wakeups(folder: string, stop: AbortController, github: Transport) {
  let changed = false;
  let wake = (): void => {};
  const watcher = watch(folder, (_event, name) => {
    if (name !== null && !name.endsWith(".json")) return;
    changed = true;
    wake();
  });
  const exit = (): void => {
    stop.abort();
    github.cancel();
  };
  let failed = false;
  watcher.on("error", () => {
    failed = true;
    exit();
  });
  process.on("SIGTERM", exit);
  process.on("SIGINT", exit);
  const nap = (ms: number, canWake: boolean): Promise<void> =>
    new Promise((resolve) => {
      if (stop.signal.aborted || (canWake && changed) || ms <= 0) return resolve();
      const done = (): void => {
        clearTimeout(timer);
        wake = () => {};
        stop.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      stop.signal.addEventListener("abort", done, { once: true });
      if (canWake) wake = done;
    });
  return {
    nap,
    failed: () => failed,
    reset: () => {
      changed = false;
    },
    close: () => {
      process.off("SIGTERM", exit);
      process.off("SIGINT", exit);
      watcher.close();
    },
  };
}

function watchVersion(path: string, changed: () => void): (() => void) | undefined {
  try {
    const watcher = watch(dirname(path), (_event, name) => {
      if (name === null || name === "SKILL.md") changed();
    });
    // The cycle check also covers directory swaps and platforms without fs.watch.
    watcher.on("error", () => watcher.close());
    return () => watcher.close();
  } catch {
    return undefined;
  }
}

function monitorVersion(env: Env, changed: () => void) {
  const skill = skillFile("SKILL.md", env);
  let version = parseSkillVersion(skill);
  const check = () => {
    const current = parseSkillVersion(skill);
    if (current === undefined) return;
    // Keep the running version so a later opt-in can still restart stale code.
    version ??= current;
    if (current !== version && deliveryAvailable(env)) changed();
  };
  return { check, close: watchVersion(skill, check) };
}

function serviceExitCode(once: boolean, reason: unknown): number {
  if (reason === RELOAD) {
    console.error("queue-watch: installed skill version changed; exiting for supervisor restart");
    return 0;
  }
  return once ? 1 : 0;
}

async function waitForNext({
  events,
  stopped,
  reload,
  interval,
  backoff,
  pauseMs,
  retry,
  heartbeat,
}: {
  events: ReturnType<typeof wakeups>;
  stopped: () => boolean;
  reload: () => void;
  interval: number;
  backoff: number;
  pauseMs: number;
  retry: boolean;
  heartbeat: () => Promise<void>;
}): Promise<void> {
  const due = Date.now() + Math.max(GAP, backoff, pauseMs);
  while (!stopped() && due - Date.now() > HEARTBEAT) {
    await events.nap(HEARTBEAT, false);
    reload();
    if (!stopped()) await heartbeat();
  }
  await events.nap(due - Date.now(), false);
  if (!retry && backoff === 0 && pauseMs === 0) await events.nap(interval - GAP, true);
}

function reportWarnings(
  reported: Set<string>,
  warnings: readonly { id: string; message: string }[],
  prune: boolean,
): void {
  for (const warning of warnings) {
    if (!reported.has(warning.id)) {
      console.error(warning.message);
      reported.add(warning.id);
    }
  }
  if (!prune) return;
  const activeIds = new Set(warnings.map(({ id }) => id));
  for (const id of reported) if (!activeIds.has(id)) reported.delete(id);
}

export async function serve(
  dir: string,
  github: Transport,
  interval: number,
  once: boolean,
  env: Env,
): Promise<number> {
  const release = tryLock(serviceLock(dir), 1000, "EXCLUSIVE");
  if (release === undefined)
    throw new Error("queue-watch already runs; action: orch queue-watch status");
  try {
    const folder = join(dir, "watches");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    invalidateDeliveryHealth(dir, Date.now());
    const stop = new AbortController();
    const events = wakeups(folder, stop, github);
    const { check: reload, close: closeVersionWatch } = monitorVersion(env, () => {
      stop.abort(RELOAD);
      github.cancel();
    });
    const reader = requestState(github, Date.now);
    const check = createCheck(dir, github, Date.now, reader);
    const deliver = deliveryCycle(dir, github, reader, env, stop.signal, reload);
    const health = healthWriter(dir);
    const stopped = () => stop.signal.aborted;
    let errors = 0;
    let reported = "";
    const reportedWarnings = new Set<string>();
    let deliveryReported = "";
    try {
      while (!stopped()) {
        reload();
        if (stopped()) break;
        events.reset();
        const { error, warnings, retry } = await check(stop.signal);
        if (stopped()) break;
        reload();
        if (stopped()) break;
        const delivery = await deliver().catch(() => ({
          ready: false,
          error: "queue notice delivery failed; action: run orch queue-watch status",
        }));
        reload();
        if (stopped()) break;
        health(error === "", Date.now(), delivery.ready);
        if (delivery.error !== "" && delivery.error !== deliveryReported)
          console.error(delivery.error);
        deliveryReported = delivery.error;
        reportWarnings(reportedWarnings, warnings, error === "" && reader.pause() === 0);
        errors = error === "" ? 0 : errors + 1;
        if (error !== "" && error !== reported) console.error(error);
        reported = error;
        if (once) return errors === 0 ? 0 : 1;
        const backoff = errors === 0 ? 0 : Math.min(interval * 2 ** errors, 120_000);
        const pauseMs = reader.pause();
        await waitForNext({
          events,
          stopped,
          reload,
          interval,
          backoff,
          pauseMs,
          retry,
          heartbeat: async () => {
            health(
              (await check(stop.signal, true)).error === "" && error === "",
              Date.now(),
              delivery.ready,
            );
          },
        });
      }
      if (events.failed()) throw new Error("watch directory became unavailable");
      return serviceExitCode(once, stop.signal.reason);
    } finally {
      closeVersionWatch?.();
      events.close();
    }
  } finally {
    release();
  }
}
