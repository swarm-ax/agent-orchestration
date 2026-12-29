// Caller-relative I/O and harness projection for live probe.
import { accessSync, constants, lstatSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

import type { YamlMap } from "../../core/yaml.ts";
import { deferNow } from "../shared/result.ts";
import { admitAssetsMapping } from "./admit.ts";
import { detectHarness, scopedProviders } from "./followups-actions.ts";
import { assetsLockPath } from "./lock.ts";
import type { ProbeSamplers } from "./probe-live-args.ts";
import type { AssetsFileOps } from "./transaction.ts";

export { detectHarness };
export { planProbeApprovals } from "./probe-approvals.ts";
export { checkFollowups, probeHelpCommand, stampUndated } from "./probe-inert.ts";
export { shellQuote } from "../../commands-dispatch/pycompat.ts";

export function callerPath(cwd: string, path: string): string {
  if (!isAbsolute(cwd) || path.split("/").includes("..")) deferNow("live probe cwd");
  return isAbsolute(path) ? path : join(cwd, path);
}

// Keep `..` uncollapsed so POSIX resolves symlinks before parent segments, matching Python.
export function catalogPathFromCwd(cwd: string, path: string): string {
  if (!isAbsolute(cwd)) deferNow("live probe cwd");
  return isAbsolute(path) ? path : `${cwd === "/" ? "" : cwd}/${path}`;
}

export function admitProbe(text: string, harness: string | undefined): YamlMap {
  return admitAssetsMapping(text, (a) => scopedProviders(a, harness));
}

// The router supplies only the local Codex sampler. A missing account directory
// proves the Claude result without opening a credential or running a live sampler.
export function localSamplers(
  supplied: ProbeSamplers,
  cwd: string,
  claudeDir: (configured: unknown) => string,
  ops: AssetsFileOps,
): ProbeSamplers {
  if (supplied.claude !== undefined) return supplied;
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
