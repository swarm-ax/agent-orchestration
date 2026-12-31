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
  let adapter: Awaited<ReturnType<typeof createT3SendAdapter>>;
  const readSafety = (thread: string) => {
    const database = adapter?.database ?? null;
    return database === null
      ? ({ target: "snapshot-unreadable", listener: "unknown" } as const)
      : readT3Safety(database, thread);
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
    adapter = deliveryEnabled(env) ? await createT3SendAdapter(env, () => {}) : null;
    if (adapter === null || signal.aborted) return { ready: false, error: "" };
    const { error } = await deliver();
    return { ready: adapter.database !== null && error === "", error };
  };
}
