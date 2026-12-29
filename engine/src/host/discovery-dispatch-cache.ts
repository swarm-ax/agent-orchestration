import { shellQuote } from "../commands-dispatch/pycompat.ts";
import type { YamlMap } from "../core/yaml.ts";
import * as disc from "./discovery.ts";

type CaptureScope = Omit<Parameters<typeof disc.discoveryCachePath>[0], "harness"> & {
  assets: YamlMap | undefined;
  now: Date;
  read: Parameters<typeof disc.readDiscoveryCache>[1];
};

function matchesHostedScope(
  cache: disc.DiscoveryCache | undefined,
  harness: string | undefined,
  scope: CaptureScope,
): cache is disc.DiscoveryCache {
  return (
    cache !== undefined &&
    cache.harness === harness &&
    cache.environment_id === disc.trimOpt(scope.environmentId) &&
    cache.pairs.length > 0 &&
    disc.isDiscoveryCacheFresh(cache, scope)
  );
}

export function conflictMessage(
  cmd: string,
  hostPath: string,
  host: string,
  local: { harness: string; path: string },
): string {
  const rerun = (harness: string) =>
    `AGENT_ORCHESTRATION_HARNESS=${shellQuote(harness)} scripts/orch ${cmd}`;
  return (
    `error: discovery captures disagree: ${hostPath} and ${local.path}\n` +
    `action: rerun with the same arguments using ${rerun(host)} or ${rerun(local.harness)}\n`
  );
}

function competingCapture(harness: string, cache: disc.DiscoveryCache, scope: CaptureScope) {
  const path = disc.discoveryCachePath({ ...scope, harness });
  const local = disc.readDiscoveryCache(path, scope.read);
  if (!matchesHostedScope(local, harness, scope)) return;
  const localPairs = new Set(local.pairs);
  const hostPairs = new Set(cache.pairs);
  if (localPairs.size !== hostPairs.size || !localPairs.isSubsetOf(hostPairs))
    return { harness, path };
  return undefined;
}
export function resolveHostedCapture(
  dispatch: ReturnType<typeof disc.discoveryHarnessContext>,
  found: disc.DiscoveryCache | undefined,
  scope: CaptureScope,
  compare: boolean,
): { ex?: disc.DiscoveryCache | undefined; conflict?: { harness: string; path: string } } {
  if (!matchesHostedScope(found, dispatch.harness, scope)) return {};
  const conflict =
    compare &&
    dispatch.local !== undefined &&
    disc.trimOpt(scope.env.AO_DISCOVERY_FILE) === undefined
      ? competingCapture(dispatch.local, found, scope)
      : undefined;
  return conflict === undefined ? { ex: found } : { ex: found, conflict };
}
