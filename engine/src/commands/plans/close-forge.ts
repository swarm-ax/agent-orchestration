import { strictUtf8 } from "../../backlog/source-json.ts";
import { pyStrip } from "../../commands-plans/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { casefold, type StatePrefixes } from "../../plan-catalog/states.ts";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readDescriptor,
  statSync,
} from "../../regular-file.ts";
import { forgeCachePath } from "../shared/sandbox.ts";
import { forgeRefs, forgeRepo, planRepo } from "./plan-fields.ts";
import type { Plan, PlansEnv } from "./plan-file.ts";
import { stateKind, unescape, type Layout } from "./table.ts";

export { forgeRepo };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const NONFINITE = pythonRegex(String.raw`"(?:[^"\\]|\\.)*"|-?Infinity|NaN`, "g");

function parseCacheJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const fixed = text.replaceAll(NONFINITE, (token) => (token.startsWith('"') ? token : "null"));
    return fixed === text ? undefined : JSON.parse(fixed);
  }
}

/** Read-only `_read_forge_cache`: returns `undefined` on absent, non-regular, unreadable, or non-object JSON. */
function readForgeCache(env: PlansEnv): Record<string, unknown> | undefined {
  const path = forgeCachePath(env.cwd, env.assetsPath);
  try {
    if (!statSync(path).isFile()) return undefined;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return undefined;
      // Uses native JSON.parse (+ non-finite fallback) so big ints and deep nesting never defer.
      const parsed: unknown = parseCacheJson(strictUtf8(readDescriptor(fd)));
      return isRecord(parsed) ? parsed : undefined;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (
      error instanceof SyntaxError ||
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
  if (cache === undefined || Object.keys(cache).length === 0) return [];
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
      const repo = ref.slice(0, hash);
      const num = ref.slice(hash + 1);
      const repoMap = Object.hasOwn(cache, repo) ? cache[repo] : undefined;
      const entry = isRecord(repoMap) && Object.hasOwn(repoMap, num) ? repoMap[num] : undefined;
      return isRecord(entry) && Object.hasOwn(entry, "state") && entry.state === "open";
    });
    if (hasOpen) open.push(row.id);
  }
  return open;
}
