// Native `--model` lookup, lock-carrier, and window confirmation helpers for K5 `exhaust` (#618).
import { existsSync } from "node:fs";

import { requireReadablePolicy } from "../../commands-routing/assets-shape.ts";
import { requireQuietAssets } from "../../commands-routing/quiet-assets.ts";
import { guarded } from "../../commands-routing/types.ts";
import type { YamlMap, YamlValue } from "../../core/entry.ts";
import {
  Defer,
  loadCatalog,
  modelGroup,
  modelKeys,
  norm,
  resolver,
  type Catalog,
  type CatalogModel,
} from "../../reviewer-selection/entry.ts";
import { skillFile } from "../../skill-dir.ts";
import { deferNow } from "../shared/result.ts";
import * as R from "./exhaust-reset.ts";
import type * as P from "./provider-edit.ts";

export type { Catalog };
export type FvMap = Map<string, P.YamlFieldValue>;
export type ModelInfo = {
  rawMid: string;
  model: CatalogModel | undefined;
  amb: boolean;
  cid: string;
};
const stripPid = (ma: string, pid: string): string => {
  const i = ma.indexOf(":");
  return i >= 0 && norm(ma.slice(0, i)) === norm(pid) ? ma.slice(i + 1) : ma;
};
export function withSelection<T>(run: () => T, cwd?: string): T {
  try {
    if (cwd !== undefined) requireReadablePolicy(cwd);
    return run();
  } catch (error) {
    if (error instanceof Defer) deferNow(error.message);
    const result = guarded(() => {
      throw error;
    });
    return deferNow(result.kind === "defer" ? result.reason : "selection needs Python");
  }
}

export const maps = (v: YamlValue | undefined): YamlMap[] => {
  const out: YamlMap[] = [];
  if (Array.isArray(v)) for (const x of v) if (x instanceof Map) out.push(x);
  return out;
};
// Exhaust handles a boolean manual reset after selection. Keep it on the original assets.
export function requireExhaustSelectionAssets(assets: YamlMap, path: string): void {
  const providers = maps(assets.get("providers")).map((pool): YamlValue => {
    if (typeof pool.get("manual_reset") !== "boolean") return pool;
    const copy = new Map(pool);
    copy.delete("manual_reset");
    return copy;
  });
  requireQuietAssets(new Map(assets).set("providers", providers), path);
}
export const truthy = (v: unknown): boolean =>
  v !== undefined && v !== null && v !== false && v !== 0 && v !== "";
export const toFv = (v: YamlValue): P.YamlFieldValue => {
  if (!(v instanceof Map)) return Array.isArray(v) ? v.map(toFv) : v;
  const o: FvMap = new Map();
  v.forEach((x, k) => o.set(k, toFv(x)));
  return o;
};

export const loadExhaustCatalog = (ap: string, catalog?: string): Catalog => {
  const p = catalog ?? skillFile("catalog.yaml");
  return existsSync(p) ? withSelection(() => loadCatalog(p, ap)) : new Map([["models", []]]);
};

export function resolveModelInfo(cat: Catalog, prov: string, ma: string | undefined): ModelInfo {
  const rawMid = ma === undefined ? "" : stripPid(ma, prov);
  const [model, amb] = withSelection(() => resolver(cat)(rawMid, true, true));
  const id = model?.get("id");
  return { rawMid, model, amb, cid: typeof id === "string" && id !== "" ? id : rawMid };
}

export function findModelGroup(
  ex: YamlMap[],
  p: YamlMap | undefined,
  ma: string,
  cat: Catalog,
  stripProvider: boolean,
): number {
  const pid = p?.get("id");
  const findRaw = stripProvider && typeof pid === "string" ? stripPid(ma, pid) : ma;
  const mg = withSelection(() => modelGroup(p, findRaw, resolver(cat)(findRaw, true, true)[0]));
  return mg === undefined ? -1 : ex.indexOf(mg);
}

export function confirmScopeWin(
  orig: YamlMap | undefined,
  tgt: FvMap | undefined,
  hit: R.ResetHit | undefined,
  now: R.Now,
  lagPref: YamlValue | undefined,
  until: string,
): { until: string; windows?: P.YamlFieldValue[] } {
  if (orig === undefined) return { until };
  const rawWins = maps(orig.get("windows"));
  if (rawWins.length > 0) {
    const m = R.matchWindow(rawWins, hit, now, lagPref);
    if (m === undefined) return { until };
    if (tgt !== undefined) {
      const ws = tgt.get("windows");
      const entry = Array.isArray(ws) ? (ws[m.idx] as FvMap | undefined) : undefined;
      if (entry !== undefined) entry.set("status", "exhausted");
      return { until: m.ts };
    }
    const windows: P.YamlFieldValue[] = [];
    for (const [i, rw] of rawWins.entries()) {
      const entry = toFv(rw) as FvMap;
      if (i === m.idx) entry.set("status", "exhausted");
      windows.push(entry);
    }
    return { until: m.ts, windows };
  }
  const m = truthy(orig.get("window")) ? R.matchWindow([orig], hit, now, lagPref) : undefined;
  return { until: m?.ts ?? until };
}

export function setIndividualLock(tgt: FvMap, info: ModelInfo, until: string): void {
  const prev = tgt.get("exhausted_models");
  if (prev !== undefined && prev !== null && !(prev instanceof Map))
    deferNow("exhausted_models not mapping");
  const same = modelKeys(info.rawMid, info.model);
  const next: FvMap = new Map();
  if (prev instanceof Map)
    for (const [k, v] of prev as FvMap) {
      if (typeof k !== "string") deferNow("exhausted_models key not string");
      if (!same.has(norm(k))) next.set(k, v);
    }
  next.set(info.cid, until);
  tgt.set("exhausted_models", next);
}

export function makeSeedGroup(
  gn: string,
  cid: string,
  indiv: boolean,
  until: string,
  note: string,
  unparsed: boolean,
): FvMap {
  const s: FvMap = new Map<string, P.YamlFieldValue>(
    indiv
      ? [
          ["name", gn],
          ["models", [cid]],
          ["exhausted_models", new Map<string, P.YamlFieldValue>([[cid, until]])],
        ]
      : [
          ["name", gn],
          ["models", cid ? [cid] : []],
          ["status", "exhausted"],
          ["exhausted_until", until],
          ["status_note", note],
        ],
  );
  if (!indiv && unparsed) s.set("unparsed", true);
  return s;
}
