import { record } from "../contracts.ts";
import type { DaemonRuntimeServices } from "../daemon-runtime-services.ts";
import { optional, positiveInt, route, text, timestamp, type Validator } from "../rpc-shape.ts";
import { isRepoIdentifier } from "../singleflight/forge-graphql.ts";
import { reconcileFleet, type ReconcileWanted } from "./reconcile.ts";

const refNumber: Validator<number> = (value): value is number =>
  positiveInt(value) && value < 2 ** 31;
// {owner/name: [numbers]}: at most 256 repos and 4096 refs, so one call stays bounded.
const wanted: Validator<ReconcileWanted> = (value): value is ReconcileWanted => {
  if (!record(value)) return false;
  const entries = Object.entries(value);
  let refs = 0;
  for (const [repo, numbers] of entries) {
    if (!isRepoIdentifier(repo)) return false; // the observer's rule (review R1-5)
    if (!Array.isArray(numbers) || numbers.length === 0 || !numbers.every(refNumber)) return false;
    refs += numbers.length;
  }
  return entries.length > 0 && entries.length <= 256 && refs <= 4096;
};
const deadlineMs: Validator<number> = (value): value is number =>
  positiveInt(value) && value >= 100 && value <= 60_000;
const clock = { nowMs: optional(timestamp) };

export const fleetRoutes = {
  // Async: the reply waits for the forge, at most timeoutMs (default AO_FLEET_RECONCILE_TIMEOUT_MS).
  "daemon.fleet.reconcile": route(
    { wanted, timeoutMs: optional(deadlineMs) },
    (services: DaemonRuntimeServices, params, signal) =>
      reconcileFleet(
        services.fleet.reconcileDeps(services.observer),
        params.wanted,
        params.timeoutMs ?? services.fleet.config.observer.timeoutMs,
        signal,
      ),
  ),
  "daemon.fleet.capacity.claim": route(
    { agent: text, repo: text, ...clock },
    (services: DaemonRuntimeServices, { agent, repo, nowMs = Date.now() }) =>
      services.fleet.capacity.claim(agent, repo, nowMs),
  ),
  "daemon.fleet.capacity.release": route(
    { claimId: text },
    (services: DaemonRuntimeServices, { claimId }) => ({
      released: services.fleet.capacity.release(claimId),
    }),
  ),
  "daemon.fleet.capacity.status": route(
    clock,
    (services: DaemonRuntimeServices, { nowMs = Date.now() }) => ({
      enabled: services.fleet.config.capacity.enabled,
      repos: services.fleet.capacity.status(nowMs),
    }),
  ),
};
