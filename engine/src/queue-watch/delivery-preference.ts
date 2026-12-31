import { homedir } from "node:os";

import { assetsPath, loadAssets, preference } from "../core/assets.ts";
import { readRegularFile } from "../regular-file.ts";
import type { Env } from "./state-dir.ts";
import { readT3Safety } from "./t3-safety.ts";
import { createT3SendAdapter } from "./t3-send.ts";

export function deliveryEnabled(env: Env): boolean {
  try {
    const path = assetsPath(env, env["HOME"] ?? homedir());
    const loaded = loadAssets(path, (file) => readRegularFile(file));
    return loaded.ok && preference(loaded.assets, "queue_watch.delivery") === "t3";
  } catch {
    return false;
  }
}

export function configuredT3Adapter(env: Env): ReturnType<typeof createT3SendAdapter> {
  return deliveryEnabled(env) ? createT3SendAdapter(env, () => {}) : null;
}

export function callerDeliveryEnabled(env: Env): boolean {
  const thread = env["T3CODE_THREAD_ID"] ?? "";
  if (thread.trim() === "") return false;
  const adapter = configuredT3Adapter(env);
  const target = readT3Safety(adapter?.database ?? null, thread)?.target;
  return target === "clear" || target === "question";
}
