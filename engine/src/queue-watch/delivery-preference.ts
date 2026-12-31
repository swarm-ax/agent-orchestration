import { homedir } from "node:os";

import { assetsPath, loadAssets, preference } from "../core/assets.ts";
import { readRegularFile } from "../regular-file.ts";
import type { Env } from "./state-dir.ts";

export function deliveryEnabled(env: Env): boolean {
  try {
    const path = assetsPath(env, env["HOME"] ?? homedir());
    const loaded = loadAssets(path, (file) => readRegularFile(file));
    return loaded.ok && preference(loaded.assets, "queue_watch.delivery") === "t3";
  } catch {
    return false;
  }
}
