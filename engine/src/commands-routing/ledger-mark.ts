// Where the select host's read of the ledger ended, and fail-closed verification of what changed
// since. A `select` reads the whole ledger once outside the lock; under the reviews lock it
// verifies only the appended tail via `tail-guard.ts`. Read only.
import { Buffer } from "node:buffer";
import * as fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { git } from "../commands/ledger/log-repo.ts";
import { suffixesOf } from "../commands/ledger/reader.ts";
import {
  ALWAYS_IRRELEVANT_EVENTS,
  captureLedgerRevision,
  DEFAULT_TAIL_MAX_BYTES,
  unaffectedTail,
  type LedgerRevision,
  type TailInvalidates,
} from "../commands/review/tail-guard.ts";
import { detectDiscoveryHarness, discoveryCachePath } from "../host/discovery.ts";
import { parseEntryLine } from "../host/ledger.ts";

const POLICIES = ["AGENTS.md", ".agents/orchestration.md"];
const GIT_STATE: ReadonlyArray<readonly string[]> = [
  ["rev-parse", "HEAD"],
  ["symbolic-ref", "-q", "HEAD"],
  ["for-each-ref", "--format=%(refname) %(objectname) %(symref)"],
  ["config", "--list"],
];
const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants;
type EnvMap = Readonly<Record<string, string | undefined>>;
type Tuple = readonly [number, number, number, number, number, number];
type RefNode = readonly [string, Tuple | string];

const NO_THROW: { readonly bigint: false; readonly throwIfNoEntry: false } = {
  bigint: false,
  throwIfNoEntry: false,
};
const hasStr = (v: string | undefined): v is string => v !== undefined && v !== "";
const statOpt = (p: string) => fs.statSync(p, NO_THROW);
const lstatOpt = (p: string) => fs.lstatSync(p, NO_THROW);
const statTuple = (s: fs.Stats): Tuple => [s.mode, s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs];
const sameTuple = (s: fs.Stats | undefined, e: Tuple): boolean =>
  s !== undefined &&
  s.mode === e[0] &&
  s.dev === e[1] &&
  s.ino === e[2] &&
  s.size === e[3] &&
  s.mtimeMs === e[4] &&
  s.ctimeMs === e[5];

/** A file's bytes; else what stands at `path`, so that one kind turning into another shows. */
function textOf(path: string): string {
  try {
    const entry = lstatOpt(path);
    if (entry === undefined) return "absent";
    if (statOpt(path)?.isFile() === true) return `file ${fs.readFileSync(path).toString("latin1")}`;
    return entry.isSymbolicLink() ? "link" : "not a file";
  } catch {
    return "unreadable";
  }
}

/** Every plan by name and text: a pause is written into one. */
function plansOf(folder: string): string[] {
  try {
    const names = fs.readdirSync(folder).filter((name) => name.endsWith(".md"));
    return names.sort().map((name) => `${name} ${textOf(join(folder, name))}`);
  } catch {
    return [textOf(folder)];
  }
}

function nodeVal(path: string): Tuple | string {
  try {
    const l = lstatOpt(path);
    if (l === undefined) return "absent";
    if (!l.isSymbolicLink()) return statTuple(l);
    const t = statOpt(path);
    return `link:${statTuple(l).join(":")}->${t === undefined ? "absent" : statTuple(t).join(":")}`;
  } catch {
    return "unreadable";
  }
}

function captureTree(dir: string, nodes: RefNode[]): boolean {
  try {
    const ds = lstatOpt(dir);
    if (ds?.isSymbolicLink() === true && statOpt(dir)?.isDirectory() === true) return false;
    if (ds?.isDirectory() !== true) return (nodes.push([dir, nodeVal(dir)]), true);
    nodes.push([dir, statTuple(ds)]);
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (!captureTree(full, nodes)) return false;
      } else if (e.isSymbolicLink() && statOpt(full)?.isDirectory() === true) return false;
      else nodes.push([full, nodeVal(full)]);
    }
    return true;
  } catch {
    return false;
  }
}

function sameNodes(nodes: readonly RefNode[]): boolean {
  try {
    return nodes.every(([p, exp]) =>
      typeof exp === "string" ? nodeVal(p) === exp : sameTuple(lstatOpt(p), exp),
    );
  } catch {
    return false;
  }
}

function gitDirs(root: string): { gitDir: string; commonDir: string } | undefined {
  try {
    const dot = join(root, ".git");
    const info = lstatOpt(dot);
    if (info?.isDirectory() === true) return { gitDir: dot, commonDir: dot };
    if (info?.isFile() !== true) return undefined;
    const raw = fs.readFileSync(dot, "utf8").trim();
    if (!raw.startsWith("gitdir:")) return undefined;
    const gitDir = resolve(root, raw.slice(7).trim());
    const cf = join(gitDir, "commondir");
    return {
      gitDir,
      commonDir:
        statOpt(cf)?.isFile() === true
          ? resolve(gitDir, fs.readFileSync(cf, "utf8").trim())
          : gitDir,
    };
  } catch {
    return undefined;
  }
}

function addGlobalConfig(paths: Set<string>, root: string, env: EnvMap): void {
  const [g, s] = [env.GIT_CONFIG_GLOBAL, env.GIT_CONFIG_SYSTEM];
  if (g !== undefined) {
    if (g !== "") paths.add(resolve(root, g));
  } else {
    if (hasStr(env.XDG_CONFIG_HOME)) paths.add(join(env.XDG_CONFIG_HOME, "git", "config"));
    if (hasStr(env.HOME))
      paths.add(join(env.HOME, ".config", "git", "config")).add(join(env.HOME, ".gitconfig"));
  }
  if (!["1", "true", "yes"].includes((env.GIT_CONFIG_NOSYSTEM ?? "").toLowerCase()) && s !== "")
    paths.add(s !== undefined ? resolve(root, s) : "/etc/gitconfig");
}

function addOriginPaths(paths: Set<string>, root: string, stdout: string, env: EnvMap): void {
  const parts = stdout.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const origin = parts[i] ?? "";
    if (!origin.startsWith("file:")) continue;
    const file = resolve(root, origin.slice(5));
    paths.add(file);
    const [rawKey = "", ...rest] = (parts[i + 1] ?? "").split("\n");
    const [key, val] = [rawKey.toLowerCase(), rest.join("\n")];
    const inc = key === "include.path" || (key.startsWith("includeif.") && key.endsWith(".path"));
    if (inc && val !== "")
      paths.add(
        val.startsWith("~/") && hasStr(env.HOME)
          ? join(env.HOME, val.slice(2))
          : resolve(dirname(file), val),
      );
  }
}

type GitPlan = { gitDir: string; commonDir: string; cfgs: readonly string[] } | undefined;

function gitPlanFor(root: string, env: EnvMap): GitPlan {
  if (hasStr(env.GIT_DIR) || hasStr(env.GIT_WORK_TREE) || hasStr(env.GIT_COMMON_DIR))
    return undefined;
  const dirs = gitDirs(root);
  if (dirs === undefined || statOpt(join(dirs.commonDir, "reftable")) !== undefined)
    return undefined;
  const listed = git({ cwd: root, env }, ["config", "--list", "--show-origin", "--null"]);
  if (listed.code !== 0) return undefined;
  const { gitDir, commonDir } = dirs;
  const paths = new Set([join(commonDir, "config"), join(gitDir, "config.worktree")]);
  if (gitDir !== commonDir) paths.add(join(gitDir, "config"));
  addGlobalConfig(paths, root, env);
  addOriginPaths(paths, root, listed.stdout, env);
  return { gitDir, commonDir, cfgs: [...paths].sort() };
}

function cacheFile(env: EnvMap, cwd: string): string[] {
  const h = detectDiscoveryHarness(env);
  if (h === undefined && (env.AO_DISCOVERY_FILE ?? "").trim() === "") return [];
  try {
    return [
      discoveryCachePath({
        harness: h ?? "harness",
        environmentId: env.T3_ENVIRONMENT_ID,
        env,
        cwd,
      }),
    ];
  } catch {
    return [];
  }
}

export function captureInputs(
  assetsPath: string,
  roots: readonly string[],
  env: EnvMap,
  cwd: string,
  extra: readonly string[] = [],
): { snapshot: string; unchanged: () => boolean } {
  const plans = roots.map((r) => gitPlanFor(r, env));
  const nodes: RefNode[] = [];
  for (const [i, plan] of plans.entries()) {
    if (plan === undefined) continue;
    const sub: RefNode[] = [];
    const dirs = plan.gitDir === plan.commonDir ? [plan.commonDir] : [plan.commonDir, plan.gitDir];
    let ok = true;
    for (const dir of dirs) {
      sub.push([join(dir, "packed-refs"), nodeVal(join(dir, "packed-refs"))]);
      if (!captureTree(join(dir, "refs"), sub)) {
        ok = false;
        break;
      }
    }
    if (ok) for (const n of sub) nodes.push(n);
    else plans[i] = undefined;
  }
  const files = [...cacheFile(env, cwd), ...extra];
  const home = dirname(assetsPath);
  const snap = (): string => {
    const seen = [
      textOf(assetsPath),
      textOf(join(home, "catalog.local.yaml")),
      ...files.map(textOf),
      ...plansOf(join(home, "plans")),
    ];
    for (const [i, root] of roots.entries()) {
      for (const name of POLICIES) seen.push(textOf(join(root, name)));
      const plan = plans[i];
      if (plan === undefined || statOpt(join(plan.commonDir, "reftable")) !== undefined)
        for (const args of GIT_STATE) seen.push(git({ cwd: root, env }, [...args]).stdout);
      else
        seen.push(
          textOf(join(root, ".git")),
          textOf(join(plan.gitDir, "commondir")),
          textOf(join(plan.gitDir, "HEAD")),
          ...plan.cfgs.map(textOf),
        );
    }
    return JSON.stringify(seen);
  };
  const snapshot = snap();
  return { snapshot, unchanged: () => snap() === snapshot && sameNodes(nodes) };
}

export const inputsOf = (assetsPath: string, roots: readonly string[], env: EnvMap): string =>
  captureInputs(assetsPath, roots, env, dirname(assetsPath)).snapshot;

export type Mark = { readonly activePath: string; readonly revision: LedgerRevision };

export function activeLedgerPath(ledger: string): string {
  try {
    return fs.realpathSync.native(ledger);
  } catch {
    try {
      return join(fs.realpathSync.native(dirname(ledger)), basename(ledger));
    } catch {
      return ledger;
    }
  }
}

export const markOf = (ledger: string): Mark => {
  const activePath = activeLedgerPath(ledger);
  return { activePath, revision: captureLedgerRevision(activePath) };
};

const stampOf = (rev: LedgerRevision, path: string) =>
  rev.find(([name]) => name === path)?.[1] ?? null;

function readExact(fd: number, buf: Buffer, pos: number): boolean {
  for (let done = 0; done < buf.length;) {
    const n = fs.readSync(fd, buf, done, buf.length - done, pos + done);
    if (n <= 0) return false;
    done += n;
  }
  return true;
}

function plainLayout(activePath: string): boolean {
  try {
    return !suffixesOf(activePath).some(
      (s) => s.startsWith(".rollup") || s === ".order" || s === ".usage.jsonl",
    );
  } catch {
    return false;
  }
}

function verifyTailLines(chunk: Buffer): boolean {
  if (chunk[chunk.length - 1] !== 0x0a) return false;
  for (const line of chunk.toString("utf8").slice(0, -1).split("\n")) parseEntryLine(line, true);
  return true;
}

function tailReadable(
  activePath: string,
  beforeRev: LedgerRevision,
  afterRev: LedgerRevision,
): boolean {
  const after = stampOf(afterRev, activePath);
  const afterSize = after === null ? 0n : BigInt(after[2]);
  if (after === null || afterSize === 0n) return true;
  const before = stampOf(beforeRev, activePath);
  const delta = afterSize - (before === null ? 0n : BigInt(before[2]));
  if (
    afterSize > BigInt(Number.MAX_SAFE_INTEGER) ||
    delta < 0n ||
    delta > BigInt(DEFAULT_TAIL_MAX_BYTES)
  )
    return false;
  let fd: number | undefined;
  try {
    fd = fs.openSync(activePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const st = fs.fstatSync(fd, { bigint: true });
    if (
      !st.isFile() ||
      st.dev !== BigInt(after[0]) ||
      st.ino !== BigInt(after[1]) ||
      st.size !== afterSize
    )
      return false;
    const buf = Buffer.allocUnsafe(delta === 0n ? 1 : Number(delta));
    if (!readExact(fd, buf, Number(afterSize - BigInt(buf.length)))) return false;
    return delta === 0n ? buf[0] === 0x0a : verifyTailLines(buf);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const defaultInvalidates: TailInvalidates = (row) =>
  typeof row.event !== "string" || !ALWAYS_IRRELEVANT_EVENTS.has(row.event);

export function tailUnaffected(
  ledger: string,
  mark: Mark,
  invalidates: TailInvalidates = defaultInvalidates,
): boolean {
  const activePath = activeLedgerPath(ledger);
  if (activePath !== mark.activePath || !plainLayout(activePath)) return false;
  const afterRev = captureLedgerRevision(activePath);
  return (
    unaffectedTail(mark.revision, afterRev, activePath, invalidates) &&
    tailReadable(activePath, mark.revision, afterRev)
  );
}
