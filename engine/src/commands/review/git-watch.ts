import { Buffer } from "node:buffer";
import * as fs from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import process from "node:process";

import { isGitStateEnv, runGit, spawnTextExec, type Exec } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import { watchGitConfigSemantic, watchScopedRefs } from "./git-config-watch.ts";
import { createReadJournal, type ReadJournal } from "./read-journal.ts";

export type PlainGitOptions = {
  readonly requireFullHistory?: boolean;
  readonly mode?: "identity" | "refs";
  readonly scoped?: boolean;
  /** Compare the local config without its `[branch "<name>"]` sections; `scoped` implies it. */
  readonly semanticConfig?: boolean;
  readonly maxEntries?: number;
  readonly exec?: Exec;
  readonly platform?: NodeJS.Platform;
};
type EnvMap = Readonly<Record<string, string | undefined>>;
const BIG = { bigint: true } as const;
const GIT_KEEP = [
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_NO_LAZY_FETCH",
  "GIT_TERMINAL_PROMPT",
];
const DARWIN_SYSTEM_CONFIGS = [
  "/Library/Developer/CommandLineTools/usr/share/git-core/gitconfig",
  "/Applications/Xcode.app/Contents/Developer/usr/share/git-core/gitconfig",
  "/opt/homebrew/etc/gitconfig",
  "/usr/local/etc/gitconfig",
];
const isNoSystem = (value: string | undefined): boolean =>
  value === "1" || value?.toLowerCase() === "true";
const GITFILE = pythonRegex(String.raw`^gitdir: ([^\x00\r\n]+)\r?\n?\Z`);
const COMMONDIR = pythonRegex(String.raw`^([^\x00\r\n]+)\r?\n?\Z`);
const SHA = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\r?\n?\Z`);
const SYMREF = pythonRegex(String.raw`^ref: (refs/[^\x00-\x20\x7f~^:?*\[\\]+)\r?\n?\Z`);
const REF_NAME = pythonRegex(String.raw`^refs/[^\x00-\x20\x7f~^:?*\[\\]+\Z`);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const realpath = (path: string): string => fs.realpathSync.native(path);
const unsupported = (): never => deferNow("unsupported or changed Git checkout");

export function lstat(path: string): fs.BigIntStats | null {
  try {
    return fs.lstatSync(path, BIG);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : unsupported();
  }
}

const identity = (stat: fs.BigIntStats): string => `${stat.mode}:${stat.dev}:${stat.ino}`;
function dirIdentity(path: string, allowLink: boolean): [string, string] {
  const before = lstat(path);
  if (!before) return unsupported();
  if (!allowLink && before.isSymbolicLink()) unsupported();
  const real = realpath(path);
  const target = lstat(real);
  if (target?.isDirectory() !== true) return unsupported();
  const link = before.isSymbolicLink() ? fs.readlinkSync(path) : "";
  if (!before.isDirectory() && !before.isSymbolicLink()) unsupported();
  return [real, `${identity(before)}\0${link}\0${identity(target)}\0${real}`];
}

export function watchDir(journal: ReadJournal, path: string, allowLink = false): string {
  const [real, signature] = dirIdentity(path, allowLink);
  journal.addCheck(() => dirIdentity(path, allowLink)[1] === signature);
  return real;
}

export function watchAbsent(journal: ReadJournal, path: string): void {
  if (lstat(path) !== null) unsupported();
  journal.addCheck(() => lstat(path) === null);
}

function readPlain(journal: ReadJournal, path: string): Buffer | undefined {
  const read = journal.readFile(path);
  if (read.kind === "absent") return undefined;
  if (read.kind !== "file" || read.symlink) return unsupported();
  return read.bytes;
}

export function gitDirs(journal: ReadJournal, rootReal: string): [string, string] {
  const dot = join(rootReal, ".git");
  if (lstat(dot)?.isDirectory() === true) return [dot, dot];
  const pointer = utf8.decode(readPlain(journal, dot) ?? unsupported());
  const path = GITFILE.exec(pointer)?.[1] ?? unsupported();
  const rawGitDir = resolve(rootReal, path);
  const gitDir = watchDir(journal, rawGitDir);
  const common = utf8.decode(readPlain(journal, join(gitDir, "commondir")) ?? unsupported());
  const commonDir = resolve(rawGitDir, COMMONDIR.exec(common)?.[1] ?? unsupported());
  if (gitDir === commonDir) unsupported();
  watchAbsent(journal, join(gitDir, "config"));
  return [gitDir, commonDir];
}

function sealConfigs(
  journal: ReadJournal,
  paths: string[],
  env: EnvMap,
  platform: NodeJS.Platform,
): Set<string> {
  const configs = [...paths];
  if (env.XDG_CONFIG_HOME !== undefined && env.XDG_CONFIG_HOME !== "")
    configs.push(join(env.XDG_CONFIG_HOME, "git", "config"));
  if (env.HOME !== undefined && env.HOME !== "")
    configs.push(join(env.HOME, ".config", "git", "config"), join(env.HOME, ".gitconfig"));
  if (!isNoSystem(env.GIT_CONFIG_NOSYSTEM)) {
    configs.push("/etc/gitconfig");
    if (platform === "darwin") configs.push(...DARWIN_SYSTEM_CONFIGS);
  }
  const origins = new Set<string>();
  for (const path of configs) {
    const read = journal.readFile(path);
    if (read.kind === "dangling") unsupported();
    if (read.kind === "file") origins.add(read.real);
  }
  return origins;
}

function topology(
  journal: ReadJournal,
  root: string,
  env: EnvMap,
  platform: NodeJS.Platform,
  scoped = false,
  semanticConfig = scoped,
) {
  const rootReal = watchDir(journal, root, true);
  const [gitDir, rawCommonDir] = gitDirs(journal, rootReal);
  const commonDir = watchDir(journal, rawCommonDir);
  watchDir(journal, join(commonDir, "objects"));
  watchDir(journal, join(commonDir, "refs"));
  watchAbsent(journal, join(commonDir, "commondir"));
  for (const dir of gitDir === commonDir ? [commonDir] : [gitDir, commonDir])
    for (const name of ["reftable", "remotes", "branches"]) watchAbsent(journal, join(dir, name));
  const head =
    readPlain(scoped ? createReadJournal() : journal, join(gitDir, "HEAD")) ?? unsupported();
  const watched = semanticConfig ? watchGitConfigSemantic(journal, commonDir, gitDir) : [];
  const local = semanticConfig ? [] : [join(commonDir, "config"), join(gitDir, "config.worktree")];
  const origins = sealConfigs(journal, local, env, platform);
  for (const path of watched) origins.add(realpath(path));
  return { rootReal, gitDir, commonDir, head, origins, remotes: new Set<string>() };
}

function envSignature(env: EnvMap, mode: PlainGitOptions["mode"]): string {
  const pairs: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (key === "HOME" || key === "XDG_CONFIG_HOME") {
      if (value !== "" && !isAbsolute(value)) unsupported();
    } else if (key.startsWith("GIT_")) {
      if (
        isGitStateEnv(key) &&
        !(mode === "refs" && key === "GIT_CONFIG_GLOBAL" && value === "/dev/null")
      )
        unsupported();
      if (
        key === "GIT_CONFIG_NOSYSTEM" &&
        !["", "0", "1", "false", "true"].includes(value.toLowerCase())
      )
        unsupported();
    } else continue;
    pairs.push(`${key}=${value}`);
  }
  return pairs.sort().join("\0");
}

const PARTIAL = pythonRegex(
  String.raw`^(extensions\.partialclone|remote\..*\.(promisor|partialclonefilter))\Z`,
);
const REMOTE_KEY = pythonRegex(String.raw`^remote\.(.+)\.[^.]+\Z`);
function addRemote(remotes: Set<string>, key: string): void {
  const remote = REMOTE_KEY.exec(key)?.[1];
  if (remote !== undefined) remotes.add(remote);
}
function validateConfig(
  output: string,
  { rootReal: cwd, origins, remotes }: Sealed,
  full?: boolean,
): void {
  const partial = (key: string) => full === true && PARTIAL.test(key);
  const fields = output.split("\0");
  if (fields.pop() !== "" || fields.length % 2 !== 0) unsupported();
  for (let i = 0; i < fields.length; i += 2) {
    const origin = fields[i] ?? "";
    if (!origin.startsWith("file:") || !origins.has(realpath(resolve(cwd, origin.slice(5)))))
      unsupported();
    const entry = fields[i + 1] ?? "";
    const newline = entry.indexOf("\n");
    const key = newline === -1 ? entry : entry.slice(0, newline);
    addRemote(remotes, key);
    const value = newline === -1 ? undefined : entry.slice(newline + 1);
    if (
      key === "" ||
      partial(key) ||
      key.startsWith("include.") ||
      key.startsWith("includeif.") ||
      key === "core.worktree" ||
      (key === "core.bare" && value?.toLowerCase() !== "false") ||
      (key === "extensions.refstorage" && value !== "files")
    )
      unsupported();
  }
}

/** A valid name of a ref that every worktree shares. */
export function plainRef(ref: string): boolean {
  const parts = ref.split("/");
  return (
    REF_NAME.test(ref) &&
    !ref.includes("..") &&
    !ref.includes("@{") &&
    !ref.endsWith(".") &&
    !parts.some((part) => part === "" || part.startsWith(".") || part.endsWith(".lock")) &&
    !["worktree", "bisect", "rewritten"].includes(parts[1] ?? "")
  );
}

function followSymrefChain(
  journal: ReadJournal,
  commonDir: string,
  bytes: Buffer,
  chain?: string[],
): void {
  const visited = new Set<string>();
  let text = utf8.decode(bytes);
  while (!SHA.test(text)) {
    const ref = SYMREF.exec(text)?.[1] ?? unsupported();
    const parts = ref.split("/");
    if (visited.size >= 8 || visited.has(ref) || !plainRef(ref)) unsupported();
    visited.add(ref);
    chain?.push(ref);
    let dir = commonDir;
    const leaf = parts.pop() ?? unsupported();
    for (const part of parts) {
      dir = join(dir, part);
      if (lstat(dir) === null) return watchAbsent(journal, dir);
      watchDir(journal, dir);
    }
    const target = readPlain(journal, join(dir, leaf));
    if (target === undefined) return;

    text = utf8.decode(target);
  }
  chain?.push(text.trim());
}

function watchRemotes(journal: ReadJournal, commonDir: string, limit: number): void {
  const root = join(commonDir, "refs", "remotes");
  if (lstat(root) === null) return watchAbsent(journal, root);
  const pending = [root];
  let seen = 0;
  for (const dir of pending) {
    watchDir(journal, dir);
    const read = journal.readDir(dir);
    if (read.kind !== "dir" || read.real !== dir) return unsupported();
    seen += read.entries.length;
    if (seen > limit) unsupported();
    for (const name of read.entries) {
      const path = join(dir, name);
      if (lstat(path)?.isDirectory() === true) pending.push(path);
      else followSymrefChain(journal, commonDir, readPlain(journal, path) ?? unsupported());
    }
  }
}

type Sealed = ReturnType<typeof topology>;

// Real git must agree with the sealed layout and read only sealed config files.
function askGit(opts: PlainGitOptions | undefined, env: EnvMap, sealed: Sealed): void {
  const exec = opts?.exec ?? spawnTextExec;
  const { rootReal, gitDir, commonDir } = sealed;
  const options = { cwd: rootReal, env, keepEnv: GIT_KEEP };
  const rev = runGit(
    exec,
    [
      "rev-parse",
      "--show-toplevel",
      "--git-dir",
      "--git-common-dir",
      "--is-bare-repository",
      "--is-inside-work-tree",
    ],
    options,
  );
  if (rev.code !== 0) unsupported();
  const [top, gd, cd, bare, inside, end, ...extra] = utf8.decode(rev.stdoutBytes).split("\n");
  if (bare !== "false" || inside !== "true" || end !== "" || extra.length !== 0) unsupported();
  const answers: [string | undefined, string][] = [
    [gd, gitDir],
    [cd, commonDir],
  ];
  for (const [answer, expected] of answers) {
    if (answer === undefined || answer === "") return unsupported();
    if (realpath(resolve(rootReal, answer)) !== expected) unsupported();
  }
  if (top === undefined || !isAbsolute(top) || realpath(top) !== rootReal) unsupported();
  const config = runGit(exec, ["config", "--list", "--show-origin", "--null"], options);
  if (config.code !== 0) unsupported();
  validateConfig(utf8.decode(config.stdoutBytes), sealed, opts?.requireFullHistory);
}

function watchRefsMode(
  journal: ReadJournal,
  gitDir: string,
  commonDir: string,
  watched: Sealed,
  opts: PlainGitOptions | undefined,
): void {
  if (gitDir !== commonDir) watchAbsent(journal, join(gitDir, "packed-refs"));
  if (opts?.scoped === true) {
    watchScopedRefs(journal, gitDir, commonDir, watched.remotes, (bytes) => {
      const chain: string[] = [];
      followSymrefChain(createReadJournal(), commonDir, bytes, chain);
      return chain;
    });
    return;
  }
  const limit = opts?.maxEntries ?? 1024;
  if (!Number.isSafeInteger(limit) || limit < 0) unsupported();
  readPlain(journal, join(commonDir, "packed-refs"));
  followSymrefChain(journal, commonDir, watched.head);
  watchRemotes(journal, commonDir, limit);
}

export function watchPlainGit(
  journal: ReadJournal,
  root: string,
  env: EnvMap,
  opts?: PlainGitOptions,
): void {
  try {
    if (!isAbsolute(root) || root.includes("\0")) unsupported();
    const snapshot = { ...env };
    const signature = envSignature(snapshot, opts?.mode);
    const sameEnv = () => envSignature(env, opts?.mode) === signature;
    const platform = opts?.platform ?? process.platform;
    const gate = createReadJournal();
    const scoped = opts?.scoped === true;
    const semantic = scoped || opts?.semanticConfig === true;
    const sealed = topology(gate, root, snapshot, platform, false, semantic);
    gate.addCheck(sameEnv);
    const { gitDir, commonDir } = sealed;
    if (opts?.requireFullHistory === true)
      for (const name of ["shallow", "info/grafts"]) watchAbsent(journal, join(commonDir, name));
    askGit(opts, snapshot, sealed);

    topology(journal, root, snapshot, platform, scoped, semantic);
    journal.addCheck(sameEnv);
    if (!gate.verify()) unsupported();
    if (opts?.mode === "identity") return;
    watchRefsMode(journal, gitDir, commonDir, sealed, opts);
  } catch {
    unsupported();
  }
}
