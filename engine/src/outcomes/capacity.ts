// The model cooldowns the ledger records (orch_capacity.py): the live capacity events `overlay`
// writes onto the assets as model locks, and the note a locked offer gets.
import { finish, handled } from "../commands-routing/types.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import type { CatalogModel } from "../reviewer-selection/catalog.ts";
import { checkView, pools, providerConfig } from "../reviewer-selection/exposed.ts";
import { modelGroup, modelKeys } from "../reviewer-selection/policy.ts";
import { parseTime, type Now } from "../reviewer-selection/quota.ts";
import type { Resolve } from "../reviewer-selection/resolve.ts";
import { Defer, norm } from "../reviewer-selection/text.ts";
import { outcomeRow, type Row } from "./rows.ts";

const ENDED: readonly unknown[] = ["complete", "capacity-success"];
const SUCCEEDED: readonly unknown[] = ["ok", "rework"];
const OFFSET = pythonRegex(String.raw`(Z|([+-])([0-9]{2}):([0-9]{2}))\s*\Z`);

function defer(what: string): never {
  throw new Defer(`capacity cooldowns: ${what}`);
}

/** A ledger row's time: `parse_time`, which defers on anything Python might read otherwise. */
const timeOf = (value: unknown, now: Now): number | undefined =>
  parseTime(value as YamlValue | undefined, now);

type Lock = { at: number; position: number; until: number | undefined; row: Row };
type Named = { row: Row; provider: string; model: string };

function named(row: Row): Named | undefined {
  const { provider, model } = row;
  return typeof provider === "string" && typeof model === "string"
    ? { row, provider, model }
    : undefined;
}

/** `identity`: the pool and catalog model a row's names stand for. */
function identity(resolve: Resolve, provider: string, model: string): string {
  const colon = model.indexOf(":");
  const raw = colon < 0 ? model : model.slice(colon + 1);
  const [resolved, ambiguous] = resolve(raw, true, true);
  const id = resolved?.get("id");
  return JSON.stringify([norm(provider), norm(!ambiguous && typeof id === "string" ? id : raw)]);
}

/** The latest capacity event of each model that has not run out. */
function latestLive(rows: readonly Row[], resolve: Resolve, now: Now): Map<string, Lock> {
  const latest = new Map<string, Lock>();
  for (const [position, row] of rows.entries()) {
    if (row.event !== "capacity") continue;
    const at = timeOf(row.ts, now);
    const until = timeOf(row.until, now);
    const names = named(row);
    if (at === undefined || at > now.ms || names === undefined) continue;
    const key = identity(resolve, names.provider, names.model);
    const known = latest.get(key);
    if (known === undefined || at >= known.at) latest.set(key, { at, position, until, row });
  }
  return new Map([...latest].filter(([, lock]) => (lock.until ?? 0) > now.ms));
}

/** The spellings of the cooling models, by pool. */
function spellingsOf(live: ReadonlyMap<string, Lock>, resolve: Resolve) {
  const spellings = new Map<string, Set<string>>();
  for (const [key, lock] of Array.from(live)) {
    const [pool] = JSON.parse(key) as [string, string];
    const model = String(lock.row.model);
    const keys = spellings.get(pool) ?? new Set<string>();
    for (const name of modelKeys(model, resolve(model, true, true)[0])) keys.add(name);
    spellings.set(pool, keys);
  }
  return spellings;
}

/** `_live_capacity`: a later success of the same model ends its cooldown. */
function liveCapacity(rows: readonly Row[], resolve: Resolve, now: Now): Lock[] {
  const live = latestLive(rows, resolve, now);
  if (live.size === 0) return [];
  const spellings = spellingsOf(live, resolve);
  for (const [position, row] of rows.entries()) {
    if (!ENDED.includes(row.event) || !SUCCEEDED.includes(row.outcome)) continue;
    const names = named(row);
    if (names === undefined) continue;
    const keys = spellings.get(norm(names.provider));
    const colon = names.model.indexOf(":");
    const head = colon < 0 ? names.model : names.model.slice(colon + 1);
    const parts = head.split("/");
    if (!keys || !parts.some((_, from) => keys.has(norm(parts.slice(from).join("/"))))) continue;
    const key = identity(resolve, names.provider, names.model);
    const lock = live.get(key);
    const at = timeOf(row.ts, now);
    if (lock === undefined || at === undefined || at > now.ms) continue;
    if (at > lock.at || (at === lock.at && position >= lock.position)) live.delete(key);
  }
  return [...live.values()];
}

const copy = (value: YamlValue): YamlValue => {
  if (Array.isArray(value)) return value.map(copy);
  if (!(value instanceof Map)) return value;
  const map: YamlMap = new Map();
  value.forEach((item, key) => map.set(key, copy(item)));
  return map;
};

/** `dict.setdefault` of a list or mapping; Python fails on a value of another kind. */
function listAt(map: YamlMap, key: string): YamlValue[] {
  if (!map.has(key)) map.set(key, []);
  const value = map.get(key);
  if (!Array.isArray(value))
    return finish(
      handled(1, [
        `error: ${key} must be a list`,
        `action: make ${key} a list in assets.yaml and rerun`,
      ]),
    );
  return value;
}

function mapAt(map: YamlMap, key: string): YamlMap {
  if (!map.has(key)) map.set(key, new Map());
  const value = map.get(key);
  if (!(value instanceof Map))
    return finish(
      handled(1, [
        `error: ${key} must be a mapping`,
        `action: make ${key} a mapping in assets.yaml and rerun`,
      ]),
    );
  return value;
}

function poolOf(assets: YamlMap, provider: string): YamlMap {
  const known = providerConfig(pools(assets), provider);
  if (known !== undefined) return known;
  const added: YamlMap = new Map([
    ["id", provider],
    ["status", "ok"],
  ]);
  listAt(assets, "providers").push(added);
  return added;
}

/** Python's overlay retains the offset, but the escalation wait message renders only UTC. */
function lockStamp(value: unknown, until: number, now: Now, requireOffset: boolean): string {
  const zone = OFFSET.exec(String(value));
  const explicit = zone?.[1];
  const offset =
    explicit === undefined
      ? now.offsetMinutes
      : (zone?.[2] === "-" ? -1 : 1) * (Number(zone?.[3] ?? 0) * 60 + Number(zone?.[4] ?? 0));
  if (requireOffset && explicit === undefined) defer("a cooldown has no explicit offset");
  if (requireOffset && offset !== 0) defer("a cooldown ends at another offset");
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0");
  const minutes = String(Math.abs(offset) % 60).padStart(2, "0");
  const local = new Date(until + offset * 60_000).toISOString().slice(0, 19);
  return `${local}${offset < 0 ? "-" : "+"}${hours}:${minutes}`;
}

function lockModel(
  assets: YamlMap,
  lock: Lock,
  resolve: Resolve,
  now: Now,
  requireOffset: boolean,
): void {
  const { row } = lock;
  // Only a lock that has yet to end is live.
  const until = lock.until as number;
  const { provider, model: raw } = row as { provider: string; model: string };
  const stamp = lockStamp(row.until, until, now, requireOffset);
  const pool = poolOf(assets, provider);
  const [model, ambiguous] = resolve(raw, true, true);
  if (ambiguous) return;
  let group = modelGroup(pool, raw, model);
  if (group === undefined) {
    group = new Map<string, YamlValue>([
      ["name", raw],
      ["models", [raw]],
    ]);
    listAt(pool, "groups").push(group);
  }
  const id = model?.get("id");
  const key = typeof id === "string" ? id : raw;
  const locks = mapAt(group, "exhausted_models");
  const old = parseTime(locks.get(key), now);
  if (old === undefined || old < until) locks.set(key, stamp);
  mapAt(group, "_capacity_models").set(key, stamp);
}

/** `overlay`: a copy of the assets with a lock per cooling model, or the assets themselves. */
export function capacityOverlay(
  assets: YamlMap,
  ledger: Iterable<Row>,
  resolve: Resolve,
  now: Now,
  requireOffset = false,
): YamlMap {
  // The rows Python ranks, with all their keys: the join's projection drops a cooldown's.
  const rows = [...ledger].flatMap((row) => {
    // Python's reader drops a written "capacity-success" line; it only derives that event.
    const kept = row.event === "capacity-success" ? undefined : outcomeRow(row);
    return kept === undefined ? [] : [{ ...row, event: kept.event }];
  });
  checkView(assets);
  const active = liveCapacity(rows, resolve, now);
  if (active.length === 0) return assets;
  const locked = copy(assets) as YamlMap;
  for (const lock of active) lockModel(locked, lock, resolve, now, requireOffset);
  return locked;
}

/** `capacity_lock_note`: the minutes a cooldown has left; undefined when the lock is not one. */
export function capacityNote(
  group: YamlMap | undefined,
  mid: string,
  model: CatalogModel | undefined,
  now: Now,
): string | undefined {
  const ends = group?.get("_capacity_models");
  if (!(ends instanceof Map)) return undefined;
  const keys = modelKeys(mid, model);
  for (const key of ends.keys()) {
    const value = ends.get(key);
    const end = keys.has(norm(key)) ? parseTime(value, now) : undefined;
    if (end !== undefined && end > now.ms)
      return `capacity backoff (${Math.floor((Math.floor((end - now.ms) / 1000) + 59) / 60)}m remaining)`;
  }
  return undefined;
}
