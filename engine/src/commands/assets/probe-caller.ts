// Caller-relative I/O and harness projection for live probe.
import { accessSync, constants, existsSync, lstatSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { pyJoin } from "../shared/paths.ts";
import { deferNow } from "../shared/result.ts";
import { detectHarness } from "./followups-actions.ts";
import { assetsLockPath, AssetsTargetError } from "./lock.ts";
import type { ProbeSamplers } from "./probe-live-args.ts";
import { resolveAssetsTarget, type AssetsFileOps } from "./transaction.ts";

export { detectHarness };
export {
  admitProbe,
  probeEditView,
  probeDocument,
  probeSaveRows,
  checkResetInputs,
  checkProbeGroups,
  groupsToRecheck,
  checkProbeLayout,
} from "./probe-document.ts";
export { planProbeApprovals } from "./probe-approvals.ts";
export { checkFollowups, stampUndated } from "./probe-inert.ts";
export { shellQuote } from "../../commands-dispatch/pycompat.ts";

// Python opens the raw path but places the ledger, cache and catalog beside its collapsed form.
// Collapse `..` only when both spellings reach the same folder.
export function collapseParents(path: string): string {
  const parts = path.split("/");
  const cut = parts.lastIndexOf("..") + 1;
  if (cut === 0) return path;
  const raw = parts.slice(0, cut).join("/");
  const plain = resolve(raw);
  const real = statSync(raw, { throwIfNoEntry: false });
  const same = statSync(plain, { throwIfNoEntry: false });
  if (real === undefined || real.dev !== same?.dev || real.ino !== same.ino)
    deferNow("probe path needs Python path resolution");
  return [plain === "/" ? "" : plain, ...parts.slice(cut)].join("/") || "/";
}

export function callerPath(cwd: string, path: string): string {
  if (!isAbsolute(cwd)) deferNow("live probe cwd");
  if (path.split("/").includes("..")) return collapseParents(catalogPathFromCwd(cwd, path));
  return isAbsolute(path) ? path : join(cwd, path);
}

// The transaction resolves away `/.`. Check the original spelling before reading
// the resolved file: the kernel requires the component before `/.` to be a directory.
export function missingDotAssets(cwd: string, path: string, init: boolean): boolean {
  if (!path.endsWith("/.") || existsSync(pyJoin(cwd, path))) return false;
  if (init) deferNow("assets");
  return true;
}

export function resolveProbeTarget(path: string, ops: AssetsFileOps, reason: string): string {
  try {
    return resolveAssetsTarget(path, ops);
  } catch (error) {
    if (error instanceof AssetsTargetError) deferNow(reason);
    throw error;
  }
}

export function capabilityPath(cwd: string, path: string): string {
  if (!isAbsolute(cwd) || path.startsWith("//") || path.endsWith("/") || path.includes("\ufffd"))
    deferNow("probe path needs Python");
  if (path === "." || path.endsWith("/.")) deferNow("probe path needs Python path resolution");
  return collapseParents(catalogPathFromCwd(cwd, path));
}

// Keep `..` uncollapsed so POSIX resolves symlinks before parent segments, matching Python.
export function catalogPathFromCwd(cwd: string, path: string): string {
  if (!isAbsolute(cwd)) deferNow("live probe cwd");
  return isAbsolute(path) ? path : `${cwd === "/" ? "" : cwd}/${path}`;
}

// The router supplies only the local Codex sampler. A missing account directory
// proves the Claude result without opening a credential or running a live sampler.
export function localSamplers(
  supplied: ProbeSamplers,
  cwd: string,
  claudeDir: (configured: unknown) => string,
  ops: AssetsFileOps,
): ProbeSamplers {
  if (Object.hasOwn(supplied, "claude") && supplied.claude !== undefined) return supplied;
  return {
    ...supplied,
    claude: (cfg) => {
      const dir = claudeDir(cfg["config_dir"]);
      if (ops.lstat(callerPath(cwd, dir)) !== undefined)
        deferNow("configured provider needs Python");
      return { ok: false, error: `unverified (no OAuth credentials in ${dir})` };
    },
  };
}

// Python reports filesystem exceptions itself. Check access without opening a
// permanent SQLite file or creating an assets directory during admission.
export function checkProbeAccess(real: string): void {
  let dir = dirname(real);
  while (lstatSync(dir, { throwIfNoEntry: false }) === undefined) {
    const parent = dirname(dir);
    if (parent === dir) deferNow("assets");
    dir = parent;
  }
  accessSync(dir, constants.W_OK | constants.X_OK);
  const lock = assetsLockPath(real);
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const info = lstatSync(lock + suffix, { throwIfNoEntry: false });
    if (info === undefined) continue;
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      (info.mode & 0o677) !== 0o600 ||
      info.uid !== process.getuid?.()
    )
      deferNow("assets lock needs Python");
  }
}

type Caller = { env: NodeJS.ProcessEnv; home: string; cwd: string };
export function liveCaller(o?: Partial<Caller>): Caller {
  const source = o?.env ?? process.env;
  const home = o?.home ?? source.HOME;
  if (home === undefined || home === "") deferNow("missing HOME");
  const env = o?.home === undefined ? source : { ...source, HOME: o.home };
  return { env, home, cwd: o?.cwd ?? process.cwd() };
}
