// Default lineage.db path resolution (#617 S1a): co-localizes beside ledger/assets, guards against
// host-store leaks via realpathSync + os.userInfo().homedir, avoids orchd's state.db, rejects unsafe dirs.
import * as fs from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";

import { assetsPath, DEFAULT_ASSETS } from "../core/entry.ts";

type Env = Readonly<Record<string, string | undefined>>;
export const DEFAULT_LINEAGE_DB_NAME = "lineage.db";
const DB = DEFAULT_LINEAGE_DB_NAME;
const LINEAGE_OFF = new Set(["off", "none", "0"]);
const STORE_OFF = new Set(["", "off", "none"]);
const UNSAFE = {
  cause: "derived state store directory is not private",
  action:
    "place --ledger inside a private 0700 directory or set AO_DAEMON_STATE_STORE to a private path",
} as const;
const LEAK_WARN =
  "lineage: ignoring host AO_DAEMON_STATE_STORE for isolated profile; action: unset AO_DAEMON_STATE_STORE or point it at an isolated path";
export type LineagePathInput = {
  readonly env?: Env;
  readonly cwd?: string;
  readonly stateDb?: string;
  readonly storeRoot?: string;
  readonly ledgerPath?: string;
  readonly assetsPath?: string;
  readonly osHomedir?: () => string | undefined;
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
const safe = <T, F = T>(fn: () => T, fb: F): T | F => {
  try {
    return fn();
  } catch {
    return fb;
  }
};
const validHome = (h: string | undefined): h is string =>
  hasStr(h) && isAbsolute(h) && h !== parse(h).root;
const inside = (p: string, d: string) =>
  p === d || p.startsWith(d.endsWith(sep) ? d : `${d}${sep}`);
const segs = (s: string) => s.split(sep).filter((p) => p !== "" && p !== ".");
const rawJoin = (raw: string, cwd: string, home?: string): string => {
  if (home !== undefined && isAbsolute(home) && (raw === "~" || raw.startsWith("~/")))
    return raw === "~" ? home : `${home}${sep}${raw.slice(2)}`;
  return isAbsolute(raw) ? raw : `${cwd}${sep}${raw}`;
};
const statD = (p: string) =>
  safe(() => fs.statSync(p, { throwIfNoEntry: false }) ?? null, false as const);
/** Expands `~` for absolute HOME and resolves symlinks left-to-right before applying `..` segments. */
export function canonicalPath(raw: string, cwd: string, home?: string, followLeaf = true): string {
  const start = rawJoin(raw, cwd, home);
  let cur = parse(start).root || sep;
  const q = segs(start.slice(cur.length));
  for (let hops = 0; q.length > 0;) {
    const seg = q.shift() as string;
    if (seg === "..") cur = dirname(cur);
    else {
      const next = join(cur, seg);
      const getLk = () => (fs.lstatSync(next).isSymbolicLink() ? fs.readlinkSync(next) : null);
      const lk = (followLeaf || q.length > 0) && hops < 40 ? safe(getLk, null) : null;
      if (lk === null) cur = next;
      else {
        hops++;
        if (isAbsolute(lk)) cur = parse(lk).root || sep;
        q.unshift(...segs(isAbsolute(lk) ? lk.slice(cur.length) : lk));
      }
    }
  }
  return cur;
}
/** True when an existing dir is owned by current uid and not world-writable (accepts 0775/0755/0700). */
export function isPrivateExistingDir(dir: string): boolean {
  const [s, uid] = [statD(dir), process.getuid?.()];
  const ok = s !== null && s !== false && s.isDirectory();
  return ok && (uid === undefined || (s.uid === uid && (s.mode & 0o002) === 0));
}
function asDerived(path: string, warning?: string): LineagePathResult {
  const dir = dirname(path);
  let ok = isPrivateExistingDir(dir);
  if (!ok && statD(dir) === null)
    for (let c = dirname(dir); ; c = dirname(c)) {
      const s = statD(c);
      if (s !== null) {
        ok = s !== false && s.isDirectory();
        break;
      }
      if (dirname(c) === c) break;
    }
  if (!ok) return { kind: "unsafe-dir", path, ...UNSAFE };
  return { kind: "path", path, derived: true, ...(warning === undefined ? {} : { warning }) };
}
function derive(input: LineagePathInput, env: Env, cwd: string, home?: string): string | undefined {
  const c = (p: string) => canonicalPath(p, cwd, home);
  if (hasStr(input.storeRoot)) return join(c(input.storeRoot), DB);
  if (hasStr(input.ledgerPath)) {
    const full = c(input.ledgerPath);
    const n = basename(full);
    return join(dirname(full), n === "ledger.jsonl" ? DB : `${n}.${DB}`);
  }
  const hasHome = home !== undefined && isAbsolute(home);
  const dirOf = (p: string) => join(c(dirname(resolve(cwd, p))), DB);
  if (hasStr(input.assetsPath)) return dirOf(input.assetsPath);
  return hasHome || hasStr(env.AGENT_ORCHESTRATION_ASSETS)
    ? dirOf(assetsPath(env, hasHome ? home : ""))
    : undefined;
}
/** Resolves the lineage SQLite path under §1.1 precedence and §1.2 isolation/anti-leak guards. */
export function resolveLineageStorePath(input: LineagePathInput = {}): LineagePathResult {
  const [env, cwd] = [input.env ?? process.env, input.cwd ?? process.cwd()];
  const [home, sw, ao] = [
    env.HOME,
    env.AO_LINEAGE?.trim().toLowerCase(),
    env.AO_DAEMON_STATE_STORE,
  ];
  if (env.AO_ENGINE === "python") return { kind: "off", reason: "python-engine", explicit: true };
  if (
    (sw !== undefined && LINEAGE_OFF.has(sw)) ||
    (ao !== undefined && STORE_OFF.has(ao.trim().toLowerCase()))
  )
    return { kind: "off", reason: "no-state-store", explicit: true };
  if (hasStr(input.stateDb)) return { kind: "path", path: input.stateDb, derived: false };
  const osHome = safe(() => (input.osHomedir ?? (() => userInfo().homedir))(), undefined);
  const toDir = (h: string) => canonicalPath(dirname(join(h, DEFAULT_ASSETS)), cwd, home);
  const pDirs = [...new Set([home, osHome].filter(validHome).map(toDir))];
  const derived = derive(input, env, cwd, home);
  const fb = (w?: string): LineagePathResult =>
    derived !== undefined
      ? asDerived(derived, w)
      : { kind: "off", reason: "no-state-store", explicit: false };
  if (!hasStr(ao)) return fb();
  const [aoReal, aoEff] = [canonicalPath(ao, cwd, home), canonicalPath(ao, cwd, home, false)];
  const targets = [aoReal, aoEff];
  if (
    pDirs.some((d) => {
      const sd = join(d, "state.db");
      const sdReal = canonicalPath(sd, cwd, home);
      return targets.some((t) => t === sd || t === sdReal);
    })
  )
    return fb();
  const leaked = pDirs.some(
    (d) =>
      targets.some((t) => inside(t, d)) && (derived === undefined || !inside(dirname(derived), d)),
  );
  if (leaked) return fb(LEAK_WARN);
  return { kind: "path", path: aoEff, derived: false };
}
