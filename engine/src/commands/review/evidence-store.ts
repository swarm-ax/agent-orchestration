// A3a of #617 (P2-1 option C3): whether `_store_imported_report` (orch_review_rounds.py) could act for
// `review-round --from-report`, decided before the round's write. `put_file` (orch_evidence_sink.py)
// does nothing when `_ready` finds no store: settings absent or null, whose default command's
// `swarmready` is not on PATH, or settings with `enabled: false`. There the round runs in the engine.
// Every other setting may store, warn or fail, so the round defers to Python before any effect.
import { accessSync, constants, statSync } from "node:fs";

import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { pyJoin } from "../landing/forge/state-files.ts";
import { Defer } from "./report-text.ts";

/** The program of `_DEFAULTS["command"]`, `swarmready evidence`: the one `_ready` looks up by default. */
const PROGRAM = "swarmready";

/** `os.path.exists(name) and os.access(name, F_OK | X_OK) and not os.path.isdir(name)`. */
function runnable(name: string): boolean {
  try {
    if (statSync(name).isDirectory()) return false;
    accessSync(name, constants.F_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** `shutil.which(name)` on POSIX for a name with no directory, with `path` as `os.environ.get("PATH")`. */
export function pyWhich(name: string, path: string | undefined): string | undefined {
  if (path === undefined) throw new Defer("shutil.which reads CS_PATH");
  if (path === "") return undefined;
  return [...new Set(path.split(":"))].map((dir) => pyJoin(dir, name)).find(runnable);
}

/** Whether `put_file` could act on this host, with `path` as `os.environ.get("PATH")`. It only reads. */
export function storeCouldAct(assets: YamlMap, path: string | undefined): boolean {
  const configured = preference(assets, "evidence_store");
  if (configured === undefined || configured === null) return pyWhich(PROGRAM, path) !== undefined;
  return !(configured instanceof Map && configured.get("enabled") === false);
}

/** The round's `reportStore`: whether the store could act, on the PATH the caller read. */
export function evidenceStore(deps: {
  readonly path: string | undefined;
}): (assets: { readonly map: YamlMap }) => boolean {
  return (assets) => storeCouldAct(assets.map, deps.path);
}
