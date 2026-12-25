// Default lineage.db path resolution (#617 S1a): co-localizes beside ledger/assets, guards against
// host-store leaks via realpathSync, avoids orchd's state.db, and rejects unsafe derived dirs.
import * as fs from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { assetsPath, DEFAULT_ASSETS } from "../core/entry.ts";

type Env = Readonly<Record<string, string | undefined>>;
export const DEFAULT_LINEAGE_DB_NAME = "lineage.db";
const LINEAGE_OFF = new Set(["off", "none", "0"]);
const STORE_OFF = new Set(["", "off", "none"]);
const UNSAFE_CAUSE = "derived state store directory is not private";
const UNSAFE_ACT =
  "place --ledger inside a private 0700 directory or set AO_DAEMON_STATE_STORE to a private path";
const LEAK_WARN =
  "lineage: ignoring host AO_DAEMON_STATE_STORE for isolated profile; action: unset AO_DAEMON_STATE_STORE or point it at an isolated path";

export type LineagePathInput = {
  readonly env?: Env;
  readonly cwd?: string;
  readonly stateDb?: string;
  readonly storeRoot?: string;
  readonly ledgerPath?: string;
  readonly assetsPath?: string;
};
export type LineagePathResult =
  | {
      readonly kind: "path";
      readonly path: string;
      readonly derived: boolean;
      readonly warning?: string;
    }
  | {
      readonly kind: "off";
      readonly reason: "python-engine" | "no-state-store";
      readonly explicit: boolean;
    }
  | {
      readonly kind: "unsafe-dir";
      readonly path: string;
      readonly cause: string;
      readonly action: string;
    };

const hasStr = (v: string | undefined): v is string => v !== undefined && v !== "";
const expand = (raw: string, cwd: string, home?: string): string => {
  if (home !== undefined && isAbsolute(home)) {
    if (raw === "~") return home;
    if (raw.startsWith("~/")) return resolve(home, raw.slice(2));
  }
  return resolve(cwd, raw);
};

/** Expands `~` for absolute HOME, resolves against `cwd`, and applies realpathSync (incl. dangling links). */
export function canonicalPath(raw: string, cwd: string, home?: string, depth = 0): string {
  const full = expand(raw, cwd, home);
  const tail: string[] = [];
  for (let cur = full; ; cur = dirname(cur)) {
    const info = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (info !== undefined) {
      try {
        const base = fs.realpathSync(cur);
        return tail.length === 0 ? base : join(base, ...tail.reverse());
      } catch {
        if (!info.isSymbolicLink() || depth >= 40) return full;
        const linked = resolve(dirname(cur), fs.readlinkSync(cur));
        const next = tail.length === 0 ? linked : join(linked, ...tail.reverse());
        return canonicalPath(next, cwd, home, depth + 1);
      }
    }
    if (dirname(cur) === cur) return full;
    tail.push(basename(cur));
  }
}

/** True when an existing dir is owned by current uid and not world-writable (accepts 0775/0755/0700). */
export function isPrivateExistingDir(dir: string): boolean {
  const info = fs.statSync(dir, { throwIfNoEntry: false });
  const uid = process.getuid?.();
  if (info === undefined || !info.isDirectory()) return false;
  return uid === undefined || (info.uid === uid && (info.mode & 0o002) === 0);
}

function asDerived(path: string, warning?: string): LineagePathResult {
  const dir = dirname(path);
  let ok = isPrivateExistingDir(dir);
  if (!ok && fs.statSync(dir, { throwIfNoEntry: false }) === undefined) {
    for (let cur = dirname(dir); ; cur = dirname(cur)) {
      const anc = fs.statSync(cur, { throwIfNoEntry: false });
      if (anc !== undefined) {
        ok = anc.isDirectory();
        break;
      }
      if (dirname(cur) === cur) break;
    }
  }
  if (!ok) return { kind: "unsafe-dir", path, cause: UNSAFE_CAUSE, action: UNSAFE_ACT };
  return warning === undefined
    ? { kind: "path", path, derived: true }
    : { kind: "path", path, derived: true, warning };
}

function derive(input: LineagePathInput, env: Env, cwd: string, home?: string): string | undefined {
  const dirOf = (p: string) => canonicalPath(dirname(expand(p, cwd, home)), cwd, home);
  const { storeRoot, ledgerPath, assetsPath: ap } = input;
  if (hasStr(storeRoot)) return join(canonicalPath(storeRoot, cwd, home), DEFAULT_LINEAGE_DB_NAME);
  if (hasStr(ledgerPath)) {
    const n = basename(ledgerPath);
    const db = n === "ledger.jsonl" ? DEFAULT_LINEAGE_DB_NAME : `${n}.${DEFAULT_LINEAGE_DB_NAME}`;
    return join(dirOf(ledgerPath), db);
  }
  if (hasStr(ap)) return join(dirOf(ap), DEFAULT_LINEAGE_DB_NAME);
  const hasHome = home !== undefined && isAbsolute(home);
  if (!hasHome && !hasStr(env.AGENT_ORCHESTRATION_ASSETS)) return undefined;
  return join(dirOf(assetsPath(env, hasHome ? home : "")), DEFAULT_LINEAGE_DB_NAME);
}

function resolveOverride(
  ao: string,
  cwd: string,
  home: string | undefined,
  hDir: string | undefined,
  derived: string | undefined,
): LineagePathResult {
  const aoReal = canonicalPath(ao, cwd, home);
  if (hDir !== undefined && aoReal === join(hDir, "state.db") && derived !== undefined)
    return asDerived(derived);
  if (
    hDir !== undefined &&
    derived !== undefined &&
    dirname(derived) !== hDir &&
    dirname(aoReal) === hDir
  )
    return asDerived(derived, LEAK_WARN);
  return { kind: "path", path: expand(ao, cwd, home), derived: false };
}

/** Resolves the lineage SQLite path under §1.1 precedence and §1.2 isolation/anti-leak guards. */
export function resolveLineageStorePath(input: LineagePathInput = {}): LineagePathResult {
  const [env, cwd] = [input.env ?? process.env, input.cwd ?? process.cwd()];
  const home = env.HOME;
  if (env.AO_ENGINE === "python") return { kind: "off", reason: "python-engine", explicit: true };
  const [sw, ao] = [env.AO_LINEAGE?.trim().toLowerCase(), env.AO_DAEMON_STATE_STORE];
  const off =
    (sw !== undefined && LINEAGE_OFF.has(sw)) ||
    (ao !== undefined && STORE_OFF.has(ao.trim().toLowerCase()));
  if (off) return { kind: "off", reason: "no-state-store", explicit: true };
  if (hasStr(input.stateDb)) return { kind: "path", path: input.stateDb, derived: false };
  const hDir =
    home !== undefined && isAbsolute(home)
      ? canonicalPath(dirname(join(home, DEFAULT_ASSETS)), cwd, home)
      : undefined;
  const derived = derive(input, env, cwd, home);
  if (hasStr(ao)) return resolveOverride(ao, cwd, home, hDir, derived);
  return derived !== undefined
    ? asDerived(derived)
    : { kind: "off", reason: "no-state-store", explicit: false };
}
