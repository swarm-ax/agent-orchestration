// Where the select host's read of the ledger ended, and fail-closed verification of what changed
// since. A `select` reads the whole ledger once outside the lock; under the reviews lock it verifies
// only the appended tail via `tail-guard.ts`. Read only.
import { Buffer } from "node:buffer";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { git } from "../commands/ledger/log-repo.ts";
import {
  ALWAYS_IRRELEVANT_EVENTS,
  captureLedgerRevision,
  unaffectedTail,
  type LedgerRevision,
  type TailInvalidates,
} from "../commands/review/tail-guard.ts";

const POLICIES = ["AGENTS.md", ".agents/orchestration.md"];
const GIT_STATE: ReadonlyArray<readonly string[]> = [
  ["rev-parse", "HEAD"],
  ["symbolic-ref", "-q", "HEAD"],
  ["for-each-ref", "--format=%(refname) %(objectname) %(symref)"],
  ["config", "--list"],
];
const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = constants;

/** A file's bytes; else what stands at `path`, so that one kind turning into another shows. */
function textOf(path: string): string {
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry === undefined) return "absent";
    const plain = statSync(path, { throwIfNoEntry: false })?.isFile() === true;
    if (plain) return `file ${readFileSync(path).toString("latin1")}`;
    return entry.isSymbolicLink() ? "link" : "not a file";
  } catch {
    return "unreadable";
  }
}

/** Every plan by name and text: a pause is written into one. */
function plansOf(folder: string): string[] {
  try {
    const names = readdirSync(folder).filter((name) => name.endsWith(".md"));
    return names.sort().map((name) => `${name} ${textOf(join(folder, name))}`);
  } catch {
    return [textOf(folder)];
  }
}

function gitDirs(root: string): { gitDir: string; commonDir: string } | undefined {
  const dot = join(root, ".git");
  try {
    const info = lstatSync(dot, { throwIfNoEntry: false });
    if (info === undefined) return undefined;
    if (info.isDirectory()) return { gitDir: dot, commonDir: dot };
    if (!info.isFile()) return undefined;
    const raw = readFileSync(dot, "utf8").trim();
    if (!raw.startsWith("gitdir:")) return undefined;
    const gitDir = resolve(root, raw.slice("gitdir:".length).trim());
    const commonFile = join(gitDir, "commondir");
    const hasCommon = statSync(commonFile, { throwIfNoEntry: false })?.isFile() === true;
    const commonDir = hasCommon ? resolve(gitDir, readFileSync(commonFile, "utf8").trim()) : gitDir;
    return { gitDir, commonDir };
  } catch {
    return undefined;
  }
}

function walkTree(dir: string, prefix = ""): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [textOf(dir)];
  }
  const out: string[] = [];
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walkTree(full, rel));
    else out.push(`${rel} ${textOf(full)}`);
  }
  return out;
}

function gitSnapshot(root: string, env: Readonly<Record<string, string | undefined>>): string[] {
  const dirs = gitDirs(root);
  if (
    dirs === undefined ||
    statSync(join(dirs.commonDir, "reftable"), { throwIfNoEntry: false }) !== undefined
  )
    return GIT_STATE.map((args) => git({ cwd: root, env }, [...args]).stdout);
  const { gitDir, commonDir } = dirs;
  const head = textOf(join(gitDir, "HEAD"));
  const seen = [head, textOf(join(commonDir, "config")), textOf(join(commonDir, "packed-refs"))];
  if (gitDir !== commonDir)
    seen.push(textOf(join(gitDir, "config")), textOf(join(gitDir, "config.worktree")));
  const lineEnd = head.indexOf("\n");
  const firstLine = (lineEnd === -1 ? head : head.slice(0, lineEnd)).replaceAll("\r", "");
  const ref = firstLine.startsWith("file ref: ")
    ? firstLine.slice("file ref: ".length).trim()
    : undefined;
  if (ref !== undefined && !ref.includes("..")) {
    seen.push(textOf(join(commonDir, ref)));
    if (gitDir !== commonDir) seen.push(textOf(join(gitDir, ref)));
  }
  seen.push(...walkTree(join(commonDir, "refs/remotes")));
  if (gitDir !== commonDir) seen.push(...walkTree(join(gitDir, "refs/remotes")));
  return seen;
}

/** What a `select` read besides the ledger: the assets, the local catalog and plans beside them, and
 * each checkout's policy and git state. */
export function inputsOf(
  assetsPath: string,
  roots: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): string {
  const home = dirname(assetsPath);
  const seen = [textOf(assetsPath), textOf(join(home, "catalog.local.yaml"))];
  seen.push(...plansOf(join(home, "plans")));
  for (const root of roots) {
    for (const name of POLICIES) seen.push(textOf(join(root, name)));
    seen.push(...gitSnapshot(root, env));
  }
  return JSON.stringify(seen);
}

export type Mark = {
  readonly activePath: string;
  readonly revision: LedgerRevision;
};

/** Canonical path of the active ledger file, even before it is created on disk. */
export function activeLedgerPath(ledger: string): string {
  try {
    return realpathSync.native(ledger);
  } catch {
    try {
      return join(realpathSync.native(dirname(ledger)), basename(ledger));
    } catch {
      return ledger;
    }
  }
}

/** Taken before the read, so that a row appended during it is checked again, never missed. */
export function markOf(ledger: string): Mark {
  const activePath = activeLedgerPath(ledger);
  return { activePath, revision: captureLedgerRevision(activePath) };
}

/** Ensures a non-empty active ledger ends with `\n` even when no bytes arrived since `mark`. */
function hasTrailingNewline(activePath: string, rev: LedgerRevision): boolean {
  const entry = rev.find(([name]) => name === activePath);
  const stamp = entry?.[1];
  if (stamp === null || stamp === undefined) return true;
  const size = typeof stamp[2] === "bigint" ? stamp[2] : BigInt(stamp[2]);
  if (size === 0n) return true;
  if (size > BigInt(Number.MAX_SAFE_INTEGER)) return false;
  let fd: number | undefined;
  try {
    fd = openSync(activePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const st = fstatSync(fd, { bigint: true });
    if (
      !st.isFile() ||
      st.dev !== BigInt(stamp[0]) ||
      st.ino !== BigInt(stamp[1]) ||
      st.size < size
    )
      return false;
    const last = Buffer.allocUnsafe(1);
    return readSync(fd, last, 0, 1, Number(size) - 1) === 1 && last[0] === 0x0a;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const defaultInvalidates: TailInvalidates = (row) =>
  typeof row.event !== "string" || !ALWAYS_IRRELEVANT_EVENTS.has(row.event);

/** Fail-closed tail check under the reviews lock using `tail-guard.ts`. */
export function tailUnaffected(
  ledger: string,
  mark: Mark,
  invalidates: TailInvalidates = defaultInvalidates,
): boolean {
  const activePath = activeLedgerPath(ledger);
  if (activePath !== mark.activePath) return false;
  const afterRev = captureLedgerRevision(activePath);
  return (
    unaffectedTail(mark.revision, afterRev, activePath, invalidates) &&
    hasTrailingNewline(activePath, afterRev)
  );
}
