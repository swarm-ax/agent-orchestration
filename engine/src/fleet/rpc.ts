import { record } from "../contracts.ts";
import type { DaemonRuntimeServices } from "../daemon-runtime-services.ts";
import { optional, positiveInt, route, text, type Validator } from "../rpc-shape.ts";
import { isRepoIdentifier } from "../singleflight/forge-graphql.ts";
import { reconcileFleet, type ReconcileWanted } from "./reconcile.ts";

// GitHub's owner/name is at most ~140 characters: a bounded identifier bounds the retained state
// (4096 claims, waiters and limits) and every reply (A2 r2 F2).
const ident: Validator<string> = (value): value is string => text(value) && value.length <= 200;
// A claimed repo follows the observer's owner/name rule (#1494 R1-5), at most 140 ASCII characters.
const repoName: Validator<string> = (value): value is string =>
  text(value) && isRepoIdentifier(value);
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
  // Claims expire on the daemon's clock only: no RPC takes a client time (R6 F2).
  "daemon.fleet.capacity.claim": route(
    { agent: ident, repo: repoName },
    (services: DaemonRuntimeServices, { agent, repo }) =>
      services.fleet.capacity.claim(agent, repo, Date.now()),
  ),
  "daemon.fleet.capacity.release": route(
    { claimId: ident },
    (services: DaemonRuntimeServices, { claimId }) => ({
      released: services.fleet.capacity.release(claimId),
    }),
  ),
  "daemon.fleet.capacity.status": route({}, (services: DaemonRuntimeServices) => ({
    enabled: services.fleet.config.capacity.enabled,
    repos: services.fleet.capacity.status(Date.now()),
  })),
};
