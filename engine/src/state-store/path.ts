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
const offRes = (
  reason: "python-engine" | "no-state-store",
  explicit: boolean,
): LineagePathResult => ({ kind: "off", reason, explicit });
const hasStr = (v: string | undefined): v is string => v !== undefined && v !== "";
const safe = <T>(fn: () => T, fb: T): T => {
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
const statD = (p: string) => {
  type D = fs.Stats | "missing" | "bad";
  return safe<D>(() => fs.statSync(p, { throwIfNoEntry: false }) ?? "missing", "bad");
};

/** Expands `~` for absolute HOME and resolves symlinks left-to-right before applying `..` segments. */
export function canonicalPath(raw: string, cwd: string, home?: string): string {
  const start = rawJoin(raw, cwd, home);
  let cur = parse(start).root || sep;
  const q = segs(start.slice(cur.length));
  for (let hops = 0; q.length > 0;) {
    const seg = q.shift() as string;
    if (seg === "..") cur = dirname(cur);
    else {
      const next = join(cur, seg);
      const getLk = () => (fs.lstatSync(next).isSymbolicLink() ? fs.readlinkSync(next) : null);
      const lk = hops < 40 ? safe(getLk, null) : null;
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
  const ok = typeof s !== "string" && s.isDirectory();
  return ok && (uid === undefined || (s.uid === uid && (s.mode & 0o002) === 0));
}

function asDerived(path: string, warning?: string): LineagePathResult {
  const dir = dirname(path);
  let ok = isPrivateExistingDir(dir);
  if (!ok && statD(dir) === "missing")
    for (let c = dirname(dir); ; c = dirname(c)) {
      const s = statD(c);
      if (s !== "missing") {
        ok = s !== "bad" && s.isDirectory();
        break;
      }
      if (dirname(c) === c) break;
    }
  if (!ok) return { kind: "unsafe-dir", path, ...UNSAFE };
  return { kind: "path", path, derived: true, ...(warning === undefined ? {} : { warning }) };
}

function derive(input: LineagePathInput, env: Env, cwd: string, home?: string): string | undefined {
  const c = (p: string) => canonicalPath(p, cwd, home);
  const { storeRoot, ledgerPath, assetsPath: ap } = input;
  if (hasStr(storeRoot)) return join(c(storeRoot), DB);
  if (hasStr(ledgerPath)) {
    const full = c(ledgerPath);
    const n = basename(full);
    return join(dirname(full), n === "ledger.jsonl" ? DB : `${n}.${DB}`);
  }
  if (hasStr(ap)) return join(dirname(c(ap)), DB);
  const hasHome = home !== undefined && isAbsolute(home);
  if (!hasHome && !hasStr(env.AGENT_ORCHESTRATION_ASSETS)) return undefined;
  return join(dirname(c(assetsPath(env, hasHome ? home : ""))), DB);
}

/** Resolves the lineage SQLite path under §1.1 precedence and §1.2 isolation/anti-leak guards. */
export function resolveLineageStorePath(input: LineagePathInput = {}): LineagePathResult {
  const [env, cwd] = [input.env ?? process.env, input.cwd ?? process.cwd()];
  const home = env.HOME;
  if (env.AO_ENGINE === "python") return offRes("python-engine", true);
  const [sw, ao] = [env.AO_LINEAGE?.trim().toLowerCase(), env.AO_DAEMON_STATE_STORE];
  const off =
    (sw !== undefined && LINEAGE_OFF.has(sw)) ||
    (ao !== undefined && STORE_OFF.has(ao.trim().toLowerCase()));
  if (off) return offRes("no-state-store", true);
  if (hasStr(input.stateDb)) return { kind: "path", path: input.stateDb, derived: false };
  const osHome = safe(() => (input.osHomedir ?? (() => userInfo().homedir))(), undefined);
  const toDir = (h: string) => canonicalPath(dirname(join(h, DEFAULT_ASSETS)), cwd, home);
  const pDirs = [...new Set([home, osHome].filter(validHome).map(toDir))];
  const derived = derive(input, env, cwd, home);
  const noStore = offRes("no-state-store", false);
  if (hasStr(ao)) {
    const aoReal = canonicalPath(ao, cwd, home);
    if (pDirs.some((d) => aoReal === canonicalPath(join(d, "state.db"), cwd, home)))
      return derived !== undefined ? asDerived(derived) : noStore;
    const leaked = pDirs.some(
      (d) => inside(aoReal, d) && (derived === undefined || !inside(dirname(derived), d)),
    );
    if (leaked) return derived !== undefined ? asDerived(derived, LEAK_WARN) : noStore;
    return { kind: "path", path: resolve(rawJoin(ao, cwd, home)), derived: false };
  }
  return derived !== undefined ? asDerived(derived) : noStore;
}
