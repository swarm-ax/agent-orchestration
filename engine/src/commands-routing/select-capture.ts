import { prepareDiscovery, type PreparedDiscovery } from "../commands/ops/discover.ts";
import { assetsPath as defaultAssetsPath } from "../core/assets.ts";
import { MAX_DISCOVERY_BYTES } from "../host/discovery-capture.ts";
import { tryLoadAssetsMap } from "../host/discovery-guard.ts";
import { usable } from "../host/discovery-live.ts";
import {
  discoveryCachePath,
  readDiscoveryCache,
  discoveryHarnessContext,
  readAssetsBytes,
  writeDiscoveryCache,
} from "../host/discovery.ts";
import { requirePortableApprovals } from "../reviewer-selection/approval-portability.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export function stageSelectDiscovery({
  env,
  cwd,
  assetsPath,
  selectCapture,
}: RoutingEnv): PreparedDiscovery | undefined {
  const { harness, freshOnly } = discoveryHarnessContext(env);
  if (harness === undefined) return undefined;
  const explicit = assetsPath === defaultAssetsPath(env, env.HOME ?? "") ? undefined : assetsPath;
  const assets = tryLoadAssetsMap(env, cwd, explicit, readAssetsBytes);
  if (assets === undefined) deferNow("assets cannot be read");
  requirePortableApprovals(assets);
  if (selectCapture !== undefined) selectCapture.attempt = { prepared: undefined };
  const prepared = prepareDiscovery(
    ["--capture", "--harness", harness, ...(explicit === undefined ? [] : ["--assets", explicit])],
    { env, cwd, loadedAssets: assets },
  );
  const captured = "exitCode" in prepared ? undefined : prepared;
  if (selectCapture !== undefined) selectCapture.attempt = { prepared: captured };
  if (captured === undefined) {
    if (freshOnly === true) return undefined;
    const cachePath = discoveryCachePath({
      harness,
      env,
      cwd,
      environmentId: env.T3_ENVIRONMENT_ID,
    });
    const candidate = readDiscoveryCache(cachePath);
    if (candidate && usable(candidate, assets, new Date()))
      return { cachePath, candidate, reused: true };
    return;
  }
  if (Buffer.byteLength(JSON.stringify(captured.candidate, null, 2) + "\n") > MAX_DISCOVERY_BYTES)
    deferNow("captured discovery is too large to read back");
  return captured;
}

export function commitSelectDiscovery(staged: PreparedDiscovery): void {
  if (staged.reused === true) return;
  try {
    writeDiscoveryCache(staged.cachePath, staged.candidate);
  } catch {
    deferNow("discovery cache cannot be written");
  }
}
