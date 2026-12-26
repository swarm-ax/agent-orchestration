// Default lineage.db path resolution (#617 S1a): co-localizes beside ledger/assets, guards against
// host-store leaks via POSIX traversal and os.userInfo().homedir, avoids orchd's state.db.
import * as fs from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, parse, sep } from "node:path";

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
const rawJoin = (raw: string, cwd: string, home?: string): string => {
  if (home !== undefined && isAbsolute(home) && (raw === "~" || raw.startsWith("~/")))
    return raw === "~" ? home : `${home}${sep}${raw.slice(2)}`;
  return isAbsolute(raw) ? raw : `${cwd}${sep}${raw}`;
};
const statD = (p: string) =>
  safe(() => fs.statSync(p, { throwIfNoEntry: false }) ?? null, false as const);
const segments = (path: string) => path.split(sep).filter(Boolean);
const invalid = (code: string): never => {
  throw Object.assign(new Error("Invalid store path: " + code), { code });
};
// join would erase the search permission check before "..".
function step(cur: string, seg: string, dirs?: ReadonlySet<string>) {
  if (dirs?.has(cur) !== true && !fs.statSync(rawJoin(seg, cur)).isDirectory()) invalid("ENOTDIR");
  return seg === ".." ? dirname(cur) : cur;
}
// Only profile probes see the plain directories the writer would create.
// The leading symRemain segments still belong to a symlink's target.
function walkPath(abs: string, isDir = true, createdDirs?: ReadonlySet<string>): string {
  let cur: string = sep;
  let hops = 0,
    symRemain = 0,
    trailing = abs.endsWith(sep);
  const q = segments(abs);
  const allowTail = (fromSym: boolean) =>
    (!fromSym || !!createdDirs) && !q.includes(".") && !q.includes("..") && (isDir || !trailing);
  const linkTarget = (next: string) => {
    if (++hops > 40) invalid("ELOOP");
    const target = fs.readlinkSync(next);
    if (!target || target.includes("\0")) invalid("ENOENT");
    return target;
  };
  while (q.length) {
    const seg = q.shift() as string;
    const fromSym = symRemain > 0;
    if (fromSym) symRemain--;
    if (seg === "." || seg === "..") {
      cur = step(cur, seg, createdDirs);
      continue;
    }
    const next = join(cur, seg);
    if (createdDirs?.has(next) === true) {
      cur = next;
      continue;
    }
    const st = fs.lstatSync(next, { throwIfNoEntry: false });
    const leaf = !q.length && !trailing && !isDir;
    if (!st) {
      if (!leaf && !allowTail(fromSym)) invalid("ENOENT");
      return join(next, ...q);
    }
    if (st.isSymbolicLink()) {
      const target = linkTarget(next);
      if (isAbsolute(target)) cur = sep;
      if (!q.length && target.endsWith(sep)) trailing = true;
      const parts = segments(target);
      q.unshift(...parts);
      symRemain += parts.length;
    } else {
      if (!leaf && !st.isDirectory()) invalid("ENOTDIR");
      cur = next;
    }
  }
  return cur;
}
export function resolveStrictPath(
  raw: string,
  cwd: string,
  home: string | undefined,
  { followLeaf }: { followLeaf: boolean },
): string {
  if (
    !raw ||
    raw === ":memory:" ||
    raw.includes("\0") ||
    raw.endsWith("/") ||
    raw.startsWith("file:")
  )
    throw new Error("Invalid state store path; action: supply a local database filename");
  const abs = rawJoin(raw, cwd, home);
  const leaf = basename(abs);
  if (leaf === "." || leaf === "..") throw new Error("Expected a database filename");
  const path = join(walkPath(dirname(abs)), leaf);
  return followLeaf ? walkPath(path, false) : path;
}
export function canonicalPath(raw: string, cwd: string, home?: string): string {
  return resolveStrictPath(raw, cwd, home, { followLeaf: true });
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
  const directory = (p: string) => walkPath(rawJoin(p, cwd, home));
  if (hasStr(input.storeRoot)) return join(directory(input.storeRoot), DB);
  if (hasStr(input.ledgerPath)) {
    const full = canonicalPath(input.ledgerPath, cwd, home);
    const n = basename(full);
    return join(dirname(full), n === "ledger.jsonl" ? DB : `${n}.${DB}`);
  }
  const hasHome = home !== undefined && isAbsolute(home);
  const dirOf = (p: string) => join(walkPath(dirname(rawJoin(p, cwd, home))), DB);
  if (hasStr(input.assetsPath)) return dirOf(input.assetsPath);
  return hasHome || hasStr(env.AGENT_ORCHESTRATION_ASSETS)
    ? dirOf(assetsPath(env, hasHome ? home : ""))
    : undefined;
}
/** Resolves the lineage SQLite path under §1.1 precedence and §1.2 isolation/anti-leak guards. */
export function resolveLineageStorePath(input: LineagePathInput = {}): LineagePathResult {
  try {
    return resolvePath(input);
  } catch (error) {
    if (
      !["ENOTDIR", "EACCES", "ENAMETOOLONG"].includes((error as NodeJS.ErrnoException).code ?? "")
    )
      throw error;
    return { kind: "unsafe-dir", path: "", ...UNSAFE };
  }
}
function probeProfiles(aoReal: string, homes: (string | undefined)[], pDirs: string[]) {
  const createdDirs = new Set<string>();
  for (let d = dirname(aoReal); !fs.lstatSync(d, { throwIfNoEntry: false }); d = dirname(d))
    createdDirs.add(d);
  for (const h of new Set(homes)) {
    if (!validHome(h)) continue;
    try {
      const dir = walkPath(dirname(rawJoin(DEFAULT_ASSETS, h)), true, createdDirs);
      pDirs.push(dir);
      if (walkPath(join(dir, "state.db"), false, createdDirs) === aoReal) return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!["EACCES", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "ENOENT"].includes(String(code)))
        throw error;
    }
  }
  return false;
}
function resolvePath(input: LineagePathInput): LineagePathResult {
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
  if (input.stateDb !== undefined)
    return {
      kind: "path",
      path: resolveStrictPath(input.stateDb, cwd, home, { followLeaf: false }),
      derived: false,
    };
  const aoReal = hasStr(ao) ? canonicalPath(ao, cwd, home) : undefined;
  const pDirs: string[] = [];
  let collision = false;
  if (aoReal !== undefined) {
    const osHome = safe(() => (input.osHomedir ?? (() => userInfo().homedir))(), undefined);
    collision = probeProfiles(aoReal, [home, osHome], pDirs);
    if (!collision && !pDirs.some((d) => inside(aoReal, d)))
      return { kind: "path", path: aoReal, derived: false };
  }
  const derived = derive(input, env, cwd, home);
  const fb = (w?: string): LineagePathResult =>
    derived !== undefined
      ? asDerived(derived, w)
      : { kind: "off", reason: "no-state-store", explicit: false };
  if (aoReal === undefined || collision) return fb();
  const leaked = pDirs.some(
    (d) => inside(aoReal, d) && (derived === undefined || !inside(dirname(derived), d)),
  );
  if (leaked) return fb(LEAK_WARN);
  return { kind: "path", path: aoReal, derived: false };
}
