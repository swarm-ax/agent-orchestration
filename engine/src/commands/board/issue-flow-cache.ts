// `_read_forge_cache` and `_observation`: what the forge cache says about a repository's flow.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { strictUtf8 } from "../../backlog/source-json.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { isDict, pyJsonLoads, type PyJson, type PyObject } from "../landing/forge/py-json.ts";
import { nodeStateFiles } from "../landing/forge/state-files.ts";
import { Defer } from "../review/report-text.ts";
import { deferNow } from "../shared/result.ts";
import { stampMicros } from "./issue-flow-summary.ts";

const CACHE_KEY = "_board_issue_flow";
const FAILURE_BACKOFF_SECONDS = 60;
const asDict = (value: PyJson | undefined): PyObject => (isDict(value) ? value : new Map());

export function cachedFlows(assetsPath: string): PyObject {
  let text: string;
  try {
    // `os.path.realpath` follows a link before the `..` after it; `path.resolve` does not.
    const home = dirname(nodeStateFiles().realpath(assetsPath));
    text = strictUtf8(readFileSync(join(home, ".forge-states.json")));
  } catch (error) {
    if (error instanceof Defer) deferNow(error.message);
    return new Map();
  }
  try {
    return asDict(asDict(pyJsonLoads(text)).get(CACHE_KEY));
  } catch (error) {
    if (error instanceof JsonDecodeError) return new Map();
    if (error instanceof Defer) deferNow(error.message);
    throw error;
  }
}

export type Observation = {
  now: number;
  forgeCacheTtlSeconds: number;
  reconcile: boolean;
  forgeAdapter?: string | undefined;
  live?: ((repo: string, sinceDay: string, days: number) => PyObject | undefined) | undefined;
};

export function observation(
  cached: PyObject,
  query: Observation,
  days: number,
  repo?: string,
  sinceDay?: string,
): PyObject | undefined {
  const stamp = stampMicros(cached.get("ts"));
  const age = stamp === undefined ? undefined : (query.now - stamp) / 1e6;
  const fresh = (limit: number): boolean => age !== undefined && age >= 0 && age < limit;
  const summary = cached.get("summary");
  const coverage = cached.get("days");
  const covered = typeof coverage === "number" && coverage >= days;
  if (fresh(query.forgeCacheTtlSeconds) && covered && isDict(summary)) return summary;
  if (!query.reconcile) return undefined;
  const failed =
    cached.get("failed") === true &&
    (cached.get("adapter") ?? null) === (query.forgeAdapter ?? null);
  if (failed && fresh(Math.min(query.forgeCacheTtlSeconds, FAILURE_BACKOFF_SECONDS)))
    return undefined;
  if (query.live === undefined || repo === undefined || sinceDay === undefined)
    return deferNow("a live issue flow fetch needs Python");
  return query.live(repo, sinceDay, days);
}
