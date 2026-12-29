// `_forge_states` over the shared forge cache (orch_item_refs.py). Whatever Python might decide
// differently defers before the lock; nothing under it does.
import { UnsupportedBacklog } from "../../backlog/identity.ts";
import { backlogMicros } from "../../backlog/timestamp.ts";
import { pythonRegex } from "../../parity/regex.ts";
import type { PyJson, PyObject } from "../landing/forge/py-json.ts";
import { sameItem } from "../landing/forge/py-value.ts";
import { deferNow } from "../shared/result.ts";
import { cachePath, readCache, updateCache } from "./forge-file.ts";
import {
  EMPTY,
  githubStates,
  map,
  merged,
  type ForgeContext,
  type ForgeOptions,
} from "./forge-gh.ts";

export { cachePath };

export type ForgeState = "open" | "closed" | "merged";
/** `now` and its `isoformat()`, the stamp written to the cache. */
export interface Instant {
  micros: number;
  iso: string;
}

export const instantOf = (micro: string, local: string): Instant => ({
  micros: backlogMicros(micro, true) ?? deferNow("invalid timestamp"),
  iso: local.replace(".000000", ""),
});

const cacheState = (value: PyJson | undefined): ForgeState | undefined =>
  value === "open" || value === "closed" || value === "merged" ? value : undefined;

const OFFSET = pythonRegex("[Z+-]");

const COMPACT_OFFSET = pythonRegex(String.raw`(T.*[+-][0-9]{2})([0-9]{2})?\Z`);

/** `created_at` as `_ts` reads it, `+0000` and `+00` included; `null` for a form only Python reads. */
export function createdMicros(value: unknown): number | null | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const full = value.replace(
      COMPACT_OFFSET,
      (_, head: string, minutes) => `${head}:${minutes ?? "00"}`,
    );
    return backlogMicros(full, true) ?? undefined;
  } catch (error) {
    if (error instanceof UnsupportedBacklog) return null;
    throw error;
  }
}

/** `_ts(entry, require_offset=True)` in microseconds; `undefined` for a stamp only Python reads. */
function readStamp(entry: PyJson | undefined): number | null | undefined {
  const value = map(entry).get("ts");
  try {
    return backlogMicros(value, true);
  } catch (error) {
    if (!(error instanceof UnsupportedBacklog)) throw error;
    // With no sign after the date, Python parses a naive time or nothing: `None` either way.
    return typeof value === "string" && OFFSET.test(value.slice(10)) ? undefined : null;
  }
}

function stampOf(entry: PyJson | undefined): number | null {
  const stamp = readStamp(entry);
  return stamp === undefined ? deferNow("timestamp outside the supported ISO form") : stamp;
}

/** Under the lock: a stamp only Python reads counts as the newest, so its entry is kept. */
export function lockedStamp(entry: PyJson | undefined): number | null {
  const stamp = readStamp(entry);
  return stamp === undefined ? Infinity : stamp;
}

/** The cache, once every entry of `repos` has a date Python and the engine read alike. */
export function admitCache(path: string, repos: Iterable<string>): PyObject {
  const cache = readCache(path);
  for (const repo of repos) map(cache.get(repo)).forEach((entry) => void stampOf(entry));
  return cache;
}

/** `_forge_lookup`: fresh entries answer from the cache; the rest are read in batches. */
function lookup(
  ctx: ForgeContext,
  options: ForgeOptions,
  wanted: ReadonlyMap<string, ReadonlySet<number>>,
  cache: PyObject,
  now: Instant,
): { states: Map<string, ForgeState>; updated: Map<string, PyJson> } {
  const states = new Map<string, ForgeState>();
  const updated = merged(cache);
  for (const repo of [...wanted.keys()].sort()) {
    const stored = new Map(
      [...map(cache.get(repo))].filter(([, entry]) => cacheState(map(entry).get("state"))),
    );
    const next = new Map<string, PyJson>();
    const missing: number[] = [];
    const repoNums = wanted.get(repo);
    for (const n of repoNums === undefined ? [] : [...repoNums].sort((a, b) => a - b)) {
      const entry = map(stored.get(String(n)));
      const stamp = cacheState(entry.get("state")) === undefined ? null : stampOf(entry);
      const age = stamp === null ? -1 : now.micros - stamp;
      if (age >= 0 && age < options.ttlSeconds * 1e6) next.set(String(n), entry);
      else missing.push(n);
    }
    for (let at = 0; at < missing.length; at += options.batchSize) {
      const batch = missing.slice(at, at + options.batchSize);
      const fetched = githubStates(ctx, options, repo, batch);
      for (const n of batch) {
        const seen = fetched.get(n);
        if (seen === undefined) continue;
        const entry = merged(map(stored.get(String(n))), seen, new Map([["ts", now.iso]]));
        next.set(String(n), entry);
      }
    }
    if (stored.size > 0 || next.size > 0) updated.set(repo, merged(stored, next));
    else updated.delete(repo);
    next.forEach((entry, n) => {
      const state = cacheState(map(entry).get("state"));
      if (state !== undefined) states.set(`${repo}#${Number(n)}`, state);
    });
  }
  return { states, updated };
}

/** `_merge_forge_cache`: this run's changes over `latest`, keeping what a concurrent run saw later. */
function mergeCache(
  latest: PyObject,
  before: PyObject,
  updated: PyObject,
  repos: Iterable<string>,
): PyObject {
  const result = merged(latest);
  for (const repo of repos) {
    if (!updated.has(repo)) {
      if (map(before.get(repo)).size > 0 && latest.has(repo))
        if (sameItem(latest.get(repo), before.get(repo))) result.delete(repo);
      continue;
    }
    const entries = map(updated.get(repo));
    const old = map(before.get(repo));
    const current = merged(map(latest.get(repo)));
    let changes = 0;
    entries.forEach((entry, n) => {
      if (sameItem(entry, old.get(n))) return;
      const stamp = lockedStamp(entry);
      const seen = lockedStamp(current.get(n));
      if (seen !== null && (stamp === null || stamp < seen)) return;
      current.set(n, entry);
      changes++;
    });
    if (changes > 0 || (!latest.has(repo) && entries.size > 0))
      result.set(repo, changes > 0 ? current : merged(entries));
  }
  return result;
}

/** Observe before board output admission. Replay only the observed changes against the locked cache. */
export function prepareForgeStates(
  ctx: ForgeContext,
  wanted: ReadonlyMap<string, ReadonlySet<number>>,
  options: ForgeOptions,
  now: Instant,
  cache: PyObject,
): {
  states: Map<string, ForgeState>;
  merge: (latest: PyObject) => PyObject;
  lock: boolean;
} {
  const cached = options.ttlSeconds > 0;
  const before = cached ? cache : EMPTY;
  const { states, updated } = lookup(ctx, options, wanted, before, now);
  const changed = cached && !sameItem(updated, before);
  const merge = (latest: PyObject): PyObject =>
    changed ? mergeCache(latest, before, updated, wanted.keys()) : latest;
  return { states, merge, lock: cached && wanted.size > 0 };
}

/** `_forge_states`: the state of each wanted `repo#n` the cache or the forge knows. */
export function forgeStates(
  ctx: ForgeContext,
  wanted: ReadonlyMap<string, ReadonlySet<number>>,
  options: ForgeOptions,
  now: Instant,
): Map<string, ForgeState> {
  if (wanted.size === 0) return new Map();
  if (options.ttlSeconds === 0) return lookup(ctx, options, wanted, EMPTY, now).states;
  const observer = ctx.env["AO_FORGE_OBSERVER_CACHE"];
  if (ctx.env["AO_NO_DAEMON"] !== "1" && observer !== undefined && observer !== "")
    return deferNow("the forge observer cache needs Python");
  const path = cachePath(ctx);
  // Writers replace the file by rename, so this read needs no lock.
  const before = admitCache(path, wanted.keys());
  const { states, updated } = lookup(ctx, options, wanted, before, now);
  if (!sameItem(updated, before))
    updateCache(
      path,
      () => admitCache(path, wanted.keys()),
      (latest) => {
        const next = mergeCache(latest, before, updated, wanted.keys());
        return sameItem(next, latest) ? undefined : next;
      },
    );
  return states;
}
