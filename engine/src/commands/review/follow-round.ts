// L3 of the P1-2/P2-1 design (#617, CRA #1329 P2-1): `review-round` on Node under an opted-in
// engine. Python records the round as before. The router reads the ledger, repository, ref and run
// the way Python's argparse and `_log_repo` do, marks the ledger (`beforePython`), lets Python run,
// and then, whatever Python's rc, hands the rows Python appended to the L2 bridge (`afterPython`).
// stdout and rc stay Python's: the bridge writes only the state store and prints its notes on
// stderr. Anything it could read otherwise (an abbreviated, repeated or valueless flag, a forge, URL
// or numbered ref, repository aliases, a `--repo-dir` below its checkout's top, a `~` path, a `..`
// after a named component, lineage off) returns `undefined` before Python starts, and `main` runs
// Python alone as it does today. A run that appends nothing has nothing to bridge, so the bridge
// opens nothing. The review options (`roundPolicy`) are not ported, so no round certifies yet: a
// round that could says so once, and Python's closing rows still close the PR.
import { realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { assetsPath, loadAssets, type ReadBytes } from "../../core/entry.ts";
import { lineageAccess, resolveLineageStorePath } from "../../state-store/entry.ts";
import { repoAliases } from "../landing/identity.ts";
import { safeRef } from "../ledger/attempt.ts";
import { git, repoOf } from "../ledger/log-repo.ts";
import { afterPython, beforePython, type BridgeInvocation } from "./after-python.ts";
import { roundLineage } from "./round-lineage.ts";

type Env = Readonly<Record<string, string | undefined>>;

export interface FollowContext {
  readonly env: Env;
  readonly cwd: string;
  /** The assets reader the router uses. */
  readonly read: ReadBytes;
  readonly stderr: (text: string) => void;
}

/** The flags the bridge reads; `--repo-name` is `--repo`'s alias, as in Python's parser. */
const KEYS = ["--assets", "--ledger", "--ref", "--repo", "--repo-name", "--repo-dir", "--run-id"];
/** Inspections that append no row: Python runs them alone. */
const READ_ONLY = new Set(["--brief", "--text-only"]);

type Target = { ledger: string; repoDir: string; invocation: BridgeInvocation };

/** The values of `KEYS`, or undefined when argparse could read them otherwise. */
function flags(argv: readonly string[]): Map<string, string> | undefined {
  const found = new Map<string, string>();
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (READ_ONLY.has(token)) return undefined;
    if (!token.startsWith("--")) continue;
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    if (!KEYS.includes(name)) {
      // An abbreviation argparse could expand to one of them, or `--` itself.
      if (KEYS.some((key) => key.startsWith(name))) return undefined;
      continue;
    }
    const value = cut < 0 ? argv[++at] : token.slice(cut + 1);
    const key = name === "--repo-name" ? "--repo" : name;
    if (value === undefined || value.startsWith("-") || found.has(key)) return undefined;
    found.set(key, value);
  }
  return found;
}

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value === "" ? undefined : value;

/** A `..` after a named component: Python's open follows a symlink there first, `resolve` drops it. */
function dotted(path: string): boolean {
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  const named = parts.findIndex((part) => part !== "..");
  return named >= 0 && parts.includes("..", named);
}

/** The ledger file's device, inode, size and change time; "" when missing, undefined if unreadable. */
function stamp(ledger: string): string | undefined {
  try {
    const info = statSync(ledger, { bigint: true, throwIfNoEntry: false });
    return info === undefined ? "" : `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
  } catch {
    return undefined;
  }
}

function toplevel(cwd: string, env: Env): string | undefined {
  const found = git({ cwd, env }, ["rev-parse", "--show-toplevel"]);
  const path = found.stdout.trim();
  return found.code === 0 && path !== "" ? path : undefined;
}

/** Python's `repo_dir`: `--repo-dir` only when it is its checkout's top, else `_default_repo_dir`. */
function repoDirOf(given: string | undefined, cwd: string, env: Env): string | undefined {
  if (given === undefined) return toplevel(cwd, env) ?? cwd;
  const dir = resolve(cwd, given);
  if (statSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true) return undefined;
  const top = toplevel(dir, env);
  return top !== undefined && realpathSync(top) === realpathSync(dir) ? dir : undefined;
}

/** What Python reads for the round, or undefined when the bridge cannot be sure. */
function target(argv: readonly string[], ctx: FollowContext): Target | undefined {
  const { env, cwd } = ctx;
  const off = lineageAccess(undefined, env);
  if (!off.ok && off.reason !== "no-state-store") return undefined;
  const found = nonEmpty(env.AO_DAEMON_STATE_STORE) === undefined ? undefined : flags(argv);
  const ref = found?.get("--ref");
  if (found === undefined || ref === undefined || !safeRef(ref)) return undefined;
  const assets = nonEmpty(found.get("--assets")) ?? assetsPath(env, env.HOME ?? "");
  const ledger =
    nonEmpty(found.get("--ledger")) ?? join(dirname(resolve(cwd, assets)), "ledger.jsonl");
  const given = found.get("--repo-dir");
  if ([assets, ledger, given ?? ""].some((path) => path.startsWith("~") || dotted(path)))
    return undefined;
  if (resolveLineageStorePath({ env, cwd, ledgerPath: ledger }).kind === "off") return undefined;
  const loaded = loadAssets(resolve(cwd, assets), ctx.read);
  if (!loaded.ok || repoAliases(loaded.assets).size > 0) return undefined;
  const repoDir = repoDirOf(given, cwd, env);
  const explicit = found.get("--repo");
  if (repoDir === undefined || explicit === "") return undefined;
  const repo = repoOf(explicit ?? "", { cwd: repoDir, env });
  if (repo === undefined) return undefined;
  const runId = nonEmpty(found.get("--run-id"));
  const invocation: BridgeInvocation = { repo, ref, runId };
  return { ledger: resolve(cwd, ledger), repoDir, invocation };
}

/**
 * Runs Python's review-round through `python`, then bridges its rows, and returns Python's rc; or
 * returns undefined, before Python starts, when the bridge cannot read the round as Python does.
 */
export async function followRound(
  argv: readonly string[],
  ctx: FollowContext,
  python: (argv: readonly string[]) => Promise<number>,
): Promise<number | undefined> {
  let found: Target | undefined;
  try {
    found = target(argv, ctx);
  } catch {
    return undefined; // a Defer or a read Python would make differently: Python runs alone
  }
  if (found === undefined) return undefined;
  const { ledger, repoDir, invocation } = found;
  const before = stamp(ledger);
  const mark = beforePython(ledger);
  const rc = await python(["review-round", ...argv]);
  // Python appended nothing (`--help`, a refusal, a hold): no row to bridge and no lock to open.
  const after = stamp(ledger);
  if (after !== undefined && after === before) return rc;
  const warn = (line: string) => {
    try {
      ctx.stderr(`${line}\n`);
    } catch {
      // A stderr that cannot take the note (EPIPE) loses only it: the later rows are still bridged.
    }
  };
  try {
    afterPython(ledger, mark, invocation, {
      lineage: roundLineage(ctx.env, () => Date.now(), warn, { ledgerPath: ledger, cwd: ctx.cwd })(
        repoDir,
      ),
    });
  } catch {
    // The bridge and its notes do not throw; whatever might, Python has run and its rc stands.
  }
  return rc;
}
