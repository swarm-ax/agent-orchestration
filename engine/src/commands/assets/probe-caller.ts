// Caller-relative I/O and harness projection for live probe.
import { accessSync, constants, lstatSync, statSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { deferNow, finish, handled } from "../shared/result.ts";
import { detectHarness } from "./followups-actions.ts";
import { assetsLockPath } from "./lock.ts";
import type { ProbeCapabilitiesOptions } from "./probe-capabilities.ts";
import type { ParsedLiveProbe, ProbeSamplers } from "./probe-live-args.ts";
import { admitPath, probeCaller, type ProbeCaller, type ProbePath } from "./probe-paths.ts";
import { resolveAssetsTarget, type AssetsFileOps } from "./transaction.ts";

export { detectHarness };
export {
  admitProbe,
  probeEditView,
  probeDocument,
  probeSaveRows,
  checkResetInputs,
  checkProbeGroups,
  checkProbeLayout,
} from "./probe-document.ts";
export { planProbeApprovals } from "./probe-approvals.ts";
export { checkFollowups, stampUndated } from "./probe-inert.ts";
export { shellQuote } from "../../commands-dispatch/pycompat.ts";

// Python opens the raw path but places the ledger, cache and catalog beside its collapsed form.
// Collapse `..` only when both spellings reach the same folder.
function collapseParents(path: string): string {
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

// Keep `..` uncollapsed so POSIX resolves symlinks before parent segments, matching Python.
function catalogPathFromCwd(cwd: string, path: string): string {
  if (!isAbsolute(cwd)) deferNow("live probe cwd");
  return isAbsolute(path) ? path : `${cwd === "/" ? "" : cwd}/${path}`;
}

export function probeAssetsTarget(
  path: ProbePath,
  ops: AssetsFileOps,
  flags: Pick<ParsedLiveProbe, "init" | "discovery">,
): { real: string; exists: boolean } | undefined {
  let seen: BigIntStats | undefined;
  try {
    seen = statSync(path.raw, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOTDIR" && flags.discovery.pairs !== undefined)
      finish(handled(1, ["action: restore read access to assets.yaml and rerun"]));
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  if (seen === undefined && !flags.init) return undefined;
  if (seen !== undefined && !seen.isFile()) deferNow("assets target is not a regular file");
  const real = admitPath(() => resolveAssetsTarget(path.raw, ops, { requireOpenable: true }));
  const actual = ops.lstat(real);
  if (actual?.dev !== seen?.dev || actual?.ino !== seen?.ino) deferNow("assets target changed");
  return { real, exists: seen !== undefined };
}

// The router supplies only the local Codex sampler. A missing account directory
// proves the Claude result without opening a credential or running a live sampler.
export function localSamplers(supplied: ProbeSamplers, ops: AssetsFileOps): ProbeSamplers {
  if (Object.hasOwn(supplied, "claude") && supplied.claude !== undefined) return supplied;
  return {
    ...supplied,
    claude: (_cfg, _now, { accountPath }) => {
      if (accountPath === undefined) deferNow("probe home needs caller account resolution");
      if (ops.lstat(accountPath.raw) !== undefined) deferNow("configured provider needs Python");
      return { ok: false, error: `unverified (no OAuth credentials in ${accountPath.shown})` };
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

export function liveCaller(o?: ProbeCapabilitiesOptions): ProbeCaller {
  const source = o?.env ?? (o?.cwd === undefined ? process.env : {});
  const env = o?.home === undefined ? source : { ...source, HOME: o.home };
  return probeCaller(o?.cwd ?? process.cwd(), env, o?.identity ?? { kind: "unknown" });
}
