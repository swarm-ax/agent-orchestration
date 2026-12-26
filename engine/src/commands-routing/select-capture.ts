import { prepareDiscovery, type PreparedDiscovery } from "../commands/ops/discover.ts";
import { assetsPath as defaultAssetsPath } from "../core/assets.ts";
import { MAX_DISCOVERY_BYTES } from "../host/discovery-capture.ts";
import { tryLoadAssetsMap } from "../host/discovery-guard.ts";
import { detectDiscoveryHarness, readAssetsBytes, writeDiscoveryCache } from "../host/discovery.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export function stageSelectDiscovery({
  env,
  cwd,
  assetsPath,
  selectCapture,
}: RoutingEnv): PreparedDiscovery | undefined {
  const harness = detectDiscoveryHarness(env);
  if (harness === undefined) return undefined;
  const explicit = assetsPath === defaultAssetsPath(env, env.HOME ?? "") ? undefined : assetsPath;
  const assets = tryLoadAssetsMap(env, cwd, explicit, readAssetsBytes);
  if (assets === undefined) deferNow("assets cannot be read");
  if (selectCapture !== undefined) selectCapture.attempt = { prepared: undefined };
  const prepared = prepareDiscovery(
    ["--capture", "--harness", harness, ...(explicit === undefined ? [] : ["--assets", explicit])],
    { env, cwd, loadedAssets: assets },
  );
  const captured = "exitCode" in prepared ? undefined : prepared;
  if (selectCapture !== undefined) selectCapture.attempt = { prepared: captured };
  if (captured === undefined) return undefined;
  if (Buffer.byteLength(JSON.stringify(captured.candidate, null, 2) + "\n") > MAX_DISCOVERY_BYTES)
    deferNow("captured discovery is too large to read back");
  return captured;
}

export function commitSelectDiscovery(staged: PreparedDiscovery): void {
  try {
    writeDiscoveryCache(staged.cachePath, staged.candidate);
  } catch {
    deferNow("discovery cache cannot be written");
  }
}
