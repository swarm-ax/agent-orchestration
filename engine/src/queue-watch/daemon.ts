import { mkdirSync, watch, type FSWatcher } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

import { parseSkillVersion } from "../daemon-identity.ts";
import { skillFile } from "../skill-dir.ts";
import { createCheck, requestState } from "./check.ts";
import { createDelivery } from "./deliver.ts";
import { deliveryEnabled } from "./delivery-preference.ts";
import type { Transport } from "./github.ts";
import { healthWriter, HEARTBEAT, serviceLock } from "./health.ts";
import { tryLock, type Env } from "./store.ts";
import { readT3Safety } from "./t3-safety.ts";
import { createT3SendAdapter } from "./t3-send.ts";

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

function watchVersion(path: string, changed: () => void): FSWatcher | undefined {
  try {
    const watcher = watch(dirname(path), (_event, name) => {
      if (name === null || name === "SKILL.md") changed();
    });
    // The cycle check also covers directory swaps and platforms without fs.watch.
    watcher.on("error", () => watcher.close());
    return watcher;
  } catch {
    return undefined;
  }
}

function deliveryCycle(
  dir: string,
  github: Transport,
  reader: ReturnType<typeof requestState>,
  env: Env,
  signal: AbortSignal,
) {
  let adapter: Awaited<ReturnType<typeof createT3SendAdapter>>;
  const deliver = createDelivery(
    dir,
    github,
    Date.now,
    (thread) =>
      adapter?.database == null
        ? { target: "snapshot-unreadable", listener: "unknown" }
        : readT3Safety(adapter.database, thread),
    (thread, text) => adapter?.sendPrepared(thread, text) ?? Promise.resolve(false),
    reader,
    signal,
  );
  return async () => {
    adapter = deliveryEnabled(env) ? await createT3SendAdapter(env, () => {}) : null;
    if (adapter === null || signal.aborted) return { ready: false, error: "" };
    const { error } = await deliver();
    return { ready: adapter.database !== null && error === "", error };
  };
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
    const stop = new AbortController();
    const events = wakeups(folder, stop, github);
    const skill = skillFile("SKILL.md", env);
    let version = parseSkillVersion(skill);
    const reload = () => {
      const current = parseSkillVersion(skill);
      if (current === undefined) return;
      version ??= current;
      if (version === current) return;
      stop.abort(RELOAD);
      github.cancel();
    };
    const versionWatch = watchVersion(skill, reload);
    const reader = requestState(github, Date.now);
    const check = createCheck(dir, github, Date.now, reader);
    const deliver = deliveryCycle(dir, github, reader, env, stop.signal);
    const health = healthWriter(dir);
    const stopped = () => stop.signal.aborted;
    let errors = 0;
    let reported = "";
    let deliveryReported = "";
    try {
      while (!stopped()) {
        reload();
        if (stopped()) break;
        events.reset();
        const { error, retry } = await check(stop.signal);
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
        errors = error === "" ? 0 : errors + 1;
        if (error !== "" && error !== reported) console.error(error);
        reported = error;
        if (once) return errors === 0 ? 0 : 1;
        const backoff = errors === 0 ? 0 : Math.min(interval * 2 ** errors, 120_000);
        const pauseMs = reader.pause();
        const due = Date.now() + Math.max(GAP, backoff, pauseMs);
        while (!stopped() && due - Date.now() > HEARTBEAT) {
          await events.nap(HEARTBEAT, false);
          reload();
          if (!stopped())
            health(
              (await check(stop.signal, true)).error === "" && error === "",
              Date.now(),
              delivery.ready,
            );
        }
        await events.nap(due - Date.now(), false);
        if (!retry && backoff === 0 && pauseMs === 0) await events.nap(interval - GAP, true);
      }
      if (events.failed()) throw new Error("watch directory became unavailable");
      return once && stop.signal.reason !== RELOAD ? 1 : 0;
    } finally {
      versionWatch?.close();
      events.close();
    }
  } finally {
    release();
  }
}
