import { mkdirSync, watch } from "node:fs";
import { join } from "node:path";
import process from "node:process";

import { createCheck } from "./check.ts";
import type { Transport } from "./github.ts";
import { healthWriter, HEARTBEAT, serviceLock } from "./health.ts";
import { tryLock } from "./store.ts";

const GAP = 1000;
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

export async function serve(
  dir: string,
  github: Transport,
  interval: number,
  once: boolean,
): Promise<number> {
  const release = tryLock(serviceLock(dir), 1000, "EXCLUSIVE");
  if (release === undefined)
    throw new Error("queue-watch already runs; action: orch queue-watch status");
  try {
    const folder = join(dir, "watches");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const stop = new AbortController();
    const events = wakeups(folder, stop, github);
    const check = createCheck(dir, github, Date.now);
    const health = healthWriter(dir);
    const stopped = () => stop.signal.aborted;
    let errors = 0;
    let reported = "";
    try {
      while (!stopped()) {
        events.reset();
        const { error, pauseMs, retry } = await check(stop.signal);
        if (stopped()) break;
        health(error === "", Date.now());
        errors = error === "" ? 0 : errors + 1;
        if (error !== "" && error !== reported) console.error(error);
        reported = error;
        if (once) return errors === 0 ? 0 : 1;
        const backoff = errors === 0 ? 0 : Math.min(interval * 2 ** errors, 120_000);
        const due = Date.now() + Math.max(GAP, backoff, pauseMs);
        while (!stopped() && due - Date.now() > HEARTBEAT) {
          await events.nap(HEARTBEAT, false);
          if (!stopped())
            health((await check(stop.signal, true)).error === "" && error === "", Date.now());
        }
        await events.nap(due - Date.now(), false);
        if (!retry && backoff === 0 && pauseMs === 0) await events.nap(interval - GAP, true);
      }
      if (events.failed()) throw new Error("watch directory became unavailable");
      return once ? 1 : 0;
    } finally {
      events.close();
    }
  } finally {
    release();
  }
}
