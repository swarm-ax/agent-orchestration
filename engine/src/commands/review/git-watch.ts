// Closed-world git checkout watcher built on ReadJournal (0 git spawns in setup and verify()).
import * as fs from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import type { ReadJournal } from "./read-journal.ts";

export type PlainGitMode = "identity" | "refs" | "history";
export type PlainGitOptions = {
  readonly mode?: PlainGitMode;
  readonly looseShas?: readonly string[];
  readonly maxWorktrees?: number;
};
type EnvMap = Readonly<Record<string, string | undefined>>;

const BIG: { readonly bigint: true } = { bigint: true };
const DEFAULT_MAX_WORKTREES = 1024;
const MAX_SYMREF_DEPTH = 8;
const ALLOWED_GIT_ENV = new Set([
  "GIT_CONFIG_NOSYSTEM",
  "GIT_NO_LAZY_FETCH",
  "GIT_TERMINAL_PROMPT",
]);
const PER_WORKTREE_REFS = ["refs/worktree/", "refs/bisect/", "refs/rewritten/"] as const;
const INCLUDE_RE = pythonRegex(String.raw`\[\s*include(?:if)?(?:\s|"|\])`, "i");
const REPO_CFG_BLOCK_RE = pythonRegex(
  String.raw`(?:^|\n)[ \t]*(?:bare[ \t]*=[ \t]*"?(?:true|yes|on|1)|worktree[ \t]*=|refstorage[ \t]*=)`,
  "i",
);
const PROMISOR_RE = pythonRegex(String.raw`\b(?:promisor|partialclonefilter)\b`, "i");
const HEX_SHA = pythonRegex(String.raw`^(?:[0-9a-f]{40}|[0-9a-f]{64})\Z`);
const hasStr = (v: string | undefined): v is string => v !== undefined && v !== "";

function lstatOpt(path: string): fs.BigIntStats | null | undefined {
  try {
    return fs.lstatSync(path, BIG);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}
function dirSig(path: string, allowLink: boolean): string | undefined {
  const ls = lstatOpt(path);
  if (!ls || (ls.isSymbolicLink() && !allowLink)) return undefined;
  try {
    const link = ls.isSymbolicLink() ? fs.readlinkSync(path) : "";
    const real = fs.realpathSync.native(path);
    if (!allowLink && real !== path) return undefined;
    const rs = lstatOpt(real);
    if (!rs || !rs.isDirectory()) return undefined;
    return `${ls.mode}:${ls.dev}:${ls.ino}:${ls.size}:${ls.mtimeNs}:${ls.ctimeNs}\0${link}\0${real}\0${rs.mode}:${rs.dev}:${rs.ino}`;
  } catch {
    return undefined;
  }
}
function watchDirId(j: ReadJournal, path: string, allowLink: boolean): string {
  const sig = dirSig(path, allowLink);
  if (sig === undefined) deferNow("git path invalid or symlinked");
  j.addCheck(() => dirSig(path, allowLink) === sig);
  return sig.split("\0")[2] ?? deferNow("git path invalid");
}
function watchAbsent(j: ReadJournal, path: string, reason: string): void {
  if (lstatOpt(path) !== null) deferNow(reason);
  j.addCheck(() => lstatOpt(path) === null);
}
function readPlainFile(j: ReadJournal, path: string): string | undefined {
  const ls = lstatOpt(path);
  if (ls === undefined || (ls !== null && ls.isSymbolicLink())) deferNow("git symlink unsupported");
  const r = j.readFile(path);
  if (r.kind === "dangling") deferNow("git dangling symlink unsupported");
  return r.kind === "file" ? r.bytes.toString("utf8") : undefined;
}
function isValidCommonRef(target: string): boolean {
  if (
    !target.startsWith("refs/") ||
    target.length <= 5 ||
    target.includes("..") ||
    target.includes("\0") ||
    target.includes("\\") ||
    target.includes("\n") ||
    target.includes("\r") ||
    target.includes("//") ||
    target.endsWith("/")
  )
    return false;
  for (const pfx of PER_WORKTREE_REFS) if (target.startsWith(pfx)) return false;
  for (const seg of target.split("/")) if (seg === "" || seg === ".") return false;
  return true;
}
function validateHead(headText: string): string {
  if (headText.includes("\0")) deferNow("invalid git HEAD");
  const trimmed = headText.trim();
  if (trimmed.includes("\n") || trimmed.includes("\r")) deferNow("invalid git HEAD");
  if (HEX_SHA.test(trimmed)) return trimmed;
  if (trimmed.startsWith("ref:") && isValidCommonRef(trimmed.slice(4).trim())) return trimmed;
  deferNow("invalid git HEAD");
}
function followSymrefChain(j: ReadJournal, initialTrimmed: string, commonDir: string): void {
  const seen = new Set<string>();
  let cur = initialTrimmed;
  for (let depth = 0; cur.startsWith("ref:");) {
    depth += 1;
    if (depth > MAX_SYMREF_DEPTH) deferNow("symref chain too deep");
    const target = cur.slice(4).trim();
    if (!isValidCommonRef(target)) deferNow("unsupported symref target");
    if (seen.has(target)) deferNow("symref cycle needs Python");
    seen.add(target);
    let segPath = commonDir;
    for (const seg of target.split("/")) {
      segPath = join(segPath, seg);
      const st = lstatOpt(segPath);
      if (st === undefined || (st !== null && st.isSymbolicLink()))
        deferNow("symlink in symref target");
    }
    const next = readPlainFile(j, join(commonDir, target));
    if (next === undefined) return;
    cur = next.trim();
  }
}
function resolveTopology(j: ReadJournal, rootReal: string): [string, string] {
  const dot = join(rootReal, ".git");
  const ls = lstatOpt(dot);
  if (!ls || ls.isSymbolicLink()) deferNow("unsupported .git entry");
  if (ls.isDirectory()) {
    const real = watchDirId(j, dot, false);
    return [real, real];
  }
  if (!ls.isFile()) deferNow("unsupported .git entry");
  const raw = (readPlainFile(j, dot) ?? "").trim();
  if (!raw.startsWith("gitdir:") || raw.includes("\n")) deferNow("unsupported .git file");
  const gitDir = watchDirId(j, resolve(rootReal, raw.slice(7).trim()), false);
  const cm = readPlainFile(j, join(gitDir, "commondir"))?.trim();
  const common = cm !== undefined && cm !== "" ? watchDirId(j, resolve(gitDir, cm), false) : gitDir;
  if (gitDir !== common)
    watchAbsent(j, join(gitDir, "config"), "worktree private config unsupported");
  return [gitDir, common];
}
function checkGitDirValid(j: ReadJournal, gitDir: string, commonDir: string): string {
  watchAbsent(j, join(commonDir, "commondir"), ".git/commondir unsupported");
  watchDirId(j, join(commonDir, "objects"), false);
  watchDirId(j, join(commonDir, "refs"), false);
  const dirs = gitDir === commonDir ? [commonDir] : [commonDir, gitDir];
  for (const d of dirs) {
    watchAbsent(j, join(d, "reftable"), "reftable git repo needs Python");
    watchAbsent(j, join(d, "remotes"), "legacy git remotes/ needs Python");
    watchAbsent(j, join(d, "branches"), "legacy git branches/ needs Python");
  }
  const head = readPlainFile(j, join(gitDir, "HEAD"));
  if (head === undefined) deferNow("git HEAD missing");
  return validateHead(head);
}
function watchConfigs(
  j: ReadJournal,
  dirs: [string, string],
  env: EnvMap,
  mode: PlainGitMode,
): void {
  const [gitDir, commonDir] = dirs;
  const repoCfgs = new Set<string>([join(commonDir, "config"), join(gitDir, "config.worktree")]);
  const paths = new Set<string>(repoCfgs);
  if (hasStr(env.XDG_CONFIG_HOME)) paths.add(join(env.XDG_CONFIG_HOME, "git", "config"));
  if (hasStr(env.HOME))
    paths.add(join(env.HOME, ".config", "git", "config")).add(join(env.HOME, ".gitconfig"));
  if (!["1", "true", "yes"].includes((env.GIT_CONFIG_NOSYSTEM ?? "").toLowerCase()))
    paths.add("/etc/gitconfig");
  for (const p of [...paths].sort()) {
    const r = j.readFile(p);
    if (r.kind === "dangling") deferNow("dangling git config");
    if (r.kind !== "file") continue;
    const text = r.bytes.toString("utf8");
    if (INCLUDE_RE.test(text)) deferNow("git config include needs Python");
    if (repoCfgs.has(p) && REPO_CFG_BLOCK_RE.test(text))
      deferNow("git repo config option needs Python");
    if (mode === "history" && PROMISOR_RE.test(text)) deferNow("partial clone config needs Python");
  }
}
function watchRefsTree(j: ReadJournal, dir: string, commonDir: string): void {
  const ls = lstatOpt(dir);
  if (ls === null) return watchAbsent(j, dir, "refs entry appeared");
  if (!ls || ls.isSymbolicLink() || !ls.isDirectory()) deferNow("symlink or non-dir in refs/");
  const d = j.readDir(dir);
  if (d.kind !== "dir") deferNow("refs/ directory unreadable");
  for (const name of d.entries) {
    const full = join(dir, name);
    const st = lstatOpt(full);
    if (!st || st.isSymbolicLink()) deferNow("symlink in refs/");
    if (st.isDirectory()) watchRefsTree(j, full, commonDir);
    else if (st.isFile()) {
      const r = j.readFile(full);
      if (r.kind === "file") {
        const text = r.bytes.toString("utf8").trim();
        if (text.startsWith("ref:")) followSymrefChain(j, text, commonDir);
      }
    } else deferNow("non-file entry in refs/");
  }
}
function watchWorktrees(
  j: ReadJournal,
  gitDir: string,
  commonDir: string,
  maxWorktrees: number,
): void {
  if (!Number.isSafeInteger(maxWorktrees) || maxWorktrees < 0)
    deferNow("invalid maxWorktrees option");
  if (gitDir !== commonDir) {
    const ch = readPlainFile(j, join(commonDir, "HEAD"));
    if (ch === undefined) deferNow("git common HEAD missing");
    followSymrefChain(j, validateHead(ch), commonDir);
  }
  const wtRoot = join(commonDir, "worktrees");
  const ls = lstatOpt(wtRoot);
  if (ls === null) return watchAbsent(j, wtRoot, "git worktrees dir appeared");
  if (!ls || ls.isSymbolicLink() || !ls.isDirectory()) deferNow("invalid git worktrees dir");
  const d = j.readDir(wtRoot);
  if (d.kind !== "dir") deferNow("git worktrees dir unreadable");
  if (d.entries.length > maxWorktrees) deferNow("too many git worktrees");
  for (const w of d.entries) {
    const wDir = join(wtRoot, w);
    const ws = lstatOpt(wDir);
    if (!ws || ws.isSymbolicLink() || !ws.isDirectory()) deferNow("invalid git worktree entry");
    readPlainFile(j, join(wDir, "HEAD"));
  }
}
function watchHistory(j: ReadJournal, commonDir: string, shas?: readonly string[]): void {
  for (const rel of [
    "shallow",
    "info/grafts",
    "objects/info/alternates",
    "objects/info/http-alternates",
    "refs/replace",
  ])
    watchAbsent(j, join(commonDir, rel), `git ${rel} needs Python`);
  if (shas === undefined || shas.length === 0) return;
  readPlainFile(j, join(commonDir, "objects", "info", "packs"));
  const packDir = join(commonDir, "objects", "pack");
  const pl = lstatOpt(packDir);
  if (pl === undefined || (pl !== null && pl.isSymbolicLink())) deferNow("symlinked pack dir");
  if (j.readDir(packDir).kind === "dangling") deferNow("dangling pack dir");
  for (const sha of shas) {
    if (!HEX_SHA.test(sha)) deferNow("invalid git object sha");
    readPlainFile(j, join(commonDir, "objects", sha.slice(0, 2), sha.slice(2)));
  }
}
function checkGitEnv(env: EnvMap): void {
  for (const [k, v] of Object.entries(env))
    if (v !== undefined && k.startsWith("GIT_") && !ALLOWED_GIT_ENV.has(k))
      deferNow("GIT_* variable needs Python");
}

export function watchPlainGit(
  journal: ReadJournal,
  absRepoRoot: string,
  env: EnvMap,
  opts?: PlainGitOptions,
): void {
  if (absRepoRoot === "" || absRepoRoot.includes("\0") || !isAbsolute(absRepoRoot))
    deferNow("git checkout root must be absolute");
  checkGitEnv(env);
  const mode = opts?.mode ?? "refs";
  if ((opts?.looseShas?.length ?? 0) > 0 && mode !== "history") deferNow("looseShas needs history");
  const rootReal = watchDirId(journal, absRepoRoot, true);
  const [gitDir, commonDir] = resolveTopology(journal, rootReal);
  const headTrimmed = checkGitDirValid(journal, gitDir, commonDir);
  watchConfigs(journal, [gitDir, commonDir], env, mode);
  if (mode === "identity") return;
  const dirs = gitDir === commonDir ? [commonDir] : [commonDir, gitDir];
  for (const d of dirs) readPlainFile(journal, join(d, "packed-refs"));
  followSymrefChain(journal, headTrimmed, commonDir);
  if (mode === "refs") watchRefsTree(journal, join(commonDir, "refs", "remotes"), commonDir);
  else {
    for (const d of dirs) watchRefsTree(journal, join(d, "refs"), commonDir);
    watchWorktrees(journal, gitDir, commonDir, opts?.maxWorktrees ?? DEFAULT_MAX_WORKTREES);
    watchHistory(journal, commonDir, opts?.looseShas);
  }
}
