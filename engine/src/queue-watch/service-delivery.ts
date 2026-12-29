import type { requestState } from "./check.ts";
import { createDelivery } from "./deliver.ts";
import { configuredT3Adapter } from "./delivery-preference.ts";
import type { Transport } from "./github.ts";
import type { Env } from "./state-dir.ts";
import { readT3Safety } from "./t3-safety.ts";

export function deliveryAvailable(env: Env): boolean {
  return configuredT3Adapter(env) !== null;
}

export function deliveryCycle(
  dir: string,
  github: Transport,
  reader: ReturnType<typeof requestState>,
  env: Env,
  signal: AbortSignal,
  beforeDeliver: () => void = () => {},
): () => Promise<{ ready: boolean; error: string }> {
  let adapter: ReturnType<typeof configuredT3Adapter>;
  let ready = false;
  const readSafety = (thread: string) => {
    const database = adapter?.database ?? null;
    const safety =
      database === null
        ? ({ target: "snapshot-unreadable", listener: "unknown" } as const)
        : readT3Safety(database, thread);
    const target = safety?.target;
    if (target !== "clear" && target !== "question" && target !== "gone") ready = false;
    return safety;
  };
  const deliver = createDelivery(
    dir,
    github,
    Date.now,
    readSafety,
    (thread, text) => adapter?.sendPrepared(thread, text) ?? Promise.resolve(false),
    reader,
    signal,
  );
  const stopped = (): boolean => signal.aborted;
  return async () => {
    adapter = configuredT3Adapter(env);
    if (adapter === null || stopped()) return { ready: false, error: "" };
    beforeDeliver();
    if (stopped()) return { ready: false, error: "" };
    // An empty thread ID is never a valid delivery target. A missing row proves
    // the reader reached a compatible projection, even on an idle cycle.
    ready = readT3Safety(adapter.database, "")?.target === "target-missing";
    const { error } = await deliver();
    return { ready: ready && error === "", error };
  };
}
