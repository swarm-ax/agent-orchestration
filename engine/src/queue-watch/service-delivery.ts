import type { requestState } from "./check.ts";
import { createDelivery } from "./deliver.ts";
import { deliveryEnabled } from "./delivery-preference.ts";
import type { Transport } from "./github.ts";
import type { Env } from "./state-dir.ts";
import { readT3Safety } from "./t3-safety.ts";
import { createT3SendAdapter } from "./t3-send.ts";

export function deliveryCycle(
  dir: string,
  github: Transport,
  reader: ReturnType<typeof requestState>,
  env: Env,
  signal: AbortSignal,
): () => Promise<{ ready: boolean; error: string }> {
  let adapter: ReturnType<typeof createT3SendAdapter>;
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
  return async () => {
    adapter = deliveryEnabled(env) ? createT3SendAdapter(env, () => {}) : null;
    if (adapter === null || signal.aborted) return { ready: false, error: "" };
    // An empty thread ID is never a valid delivery target. A missing row proves
    // the reader reached a compatible projection, even on an idle cycle.
    ready = readT3Safety(adapter.database, "")?.target === "target-missing";
    const { error } = await deliver();
    return { ready: ready && error === "", error };
  };
}
