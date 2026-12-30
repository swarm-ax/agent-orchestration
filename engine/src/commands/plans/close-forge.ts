import { strictUtf8 } from "../../backlog/source-json.ts";
import { pyStrip } from "../../commands-plans/types.ts";
import { casefold, type StatePrefixes } from "../../plan-catalog/states.ts";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readDescriptor,
  statSync,
} from "../../regular-file.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { isDict, pyJsonLoads, type PyObject } from "../landing/forge/py-json.ts";
import { forgeCachePath } from "../shared/sandbox.ts";
import { forgeRefs, forgeRepo, planRepo } from "./plan-fields.ts";
import type { Plan, PlansEnv } from "./plan-file.ts";
import { stateKind, unescape, type Layout } from "./table.ts";

export { forgeRepo };

/** Read-only `_read_forge_cache`: returns `undefined` on absent, non-regular, unreadable, or non-object JSON. */
function readForgeCache(env: PlansEnv): PyObject | undefined {
  const path = forgeCachePath(env.cwd, env.assetsPath);
  try {
    if (!statSync(path).isFile()) return undefined;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return undefined;
      const parsed = pyJsonLoads(strictUtf8(readDescriptor(fd)));
      return isDict(parsed) ? parsed : undefined;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (
      error instanceof JsonDecodeError ||
      error instanceof TypeError ||
      (error instanceof Error && "code" in error)
    )
      return undefined;
    throw error;
  }
}

/** Done (non-dropped) rows whose refs appear as `"open"` in `.forge-states.json` (read-only, no forge). */
export function cachedOpenRefs(
  env: PlansEnv,
  plan: Plan,
  layout: Layout,
  options: { folded: StatePrefixes; defaultRepo: string | undefined; forgeBatch: number },
): string[] {
  const cache = readForgeCache(env);
  if (cache === undefined || cache.size === 0) return [];
  const defaultRepo = planRepo(plan, options.defaultRepo);
  const refCol = layout.columns.get("ref");
  const open: string[] = [];
  for (const row of layout.rows) {
    if (stateKind(row.state, options.folded) !== "done") continue;
    if (pyStrip(casefold(row.state)) === "dropped") continue;
    const cell = refCol === undefined ? "" : unescape(row.cells[refCol] ?? "");
    const { refs } = forgeRefs(cell, defaultRepo, options.forgeBatch);
    const hasOpen = [...refs].some((ref) => {
      const hash = ref.lastIndexOf("#");
      const repoMap = cache.get(ref.slice(0, hash));
      const entry = isDict(repoMap) ? repoMap.get(ref.slice(hash + 1)) : undefined;
      return isDict(entry) && entry.get("state") === "open";
    });
    if (hasOpen) open.push(row.id);
  }
  return open;
}
