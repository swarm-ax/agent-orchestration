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
    cache.pairs.length > 0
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

function competingCapture(harness: string, scope: CaptureScope) {
  const path = disc.discoveryCachePath({ ...scope, harness });
  const cache = disc.readDiscoveryCache(path, scope.read);
  if (!matchesHostedScope(cache, harness, scope) || !disc.isDiscoveryCacheFresh(cache, scope))
    return undefined;
  return { path, harness, cache };
}

export function resolveHostedCapture(
  dispatch: ReturnType<typeof disc.discoveryHarnessContext>,
  found: disc.DiscoveryCache | undefined,
  scope: CaptureScope,
  compare: boolean,
): { ex?: disc.DiscoveryCache | undefined; conflict?: { harness: string; path: string } } {
  if (!matchesHostedScope(found, dispatch.harness, scope)) return {};
  const local =
    compare &&
    dispatch.local !== undefined &&
    disc.trimOpt(scope.env.AO_DISCOVERY_FILE) === undefined
      ? competingCapture(dispatch.local, scope)
      : undefined;
  if (!disc.isDiscoveryCacheFresh(found, scope))
    return dispatch.freshOnly === true || local !== undefined ? {} : { ex: found };
  if (local === undefined) return { ex: found };
  const localPairs = new Set(local.cache.pairs);
  const hostPairs = new Set(found.pairs);
  return localPairs.size === hostPairs.size && localPairs.isSubsetOf(hostPairs)
    ? { ex: found }
    : { ex: found, conflict: local };
}
