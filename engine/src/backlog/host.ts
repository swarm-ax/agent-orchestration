import { dirname, join } from "node:path";

import { deferNow } from "../commands/shared/result.ts";
import { admitBacklogConfig, itemConfig } from "./config.ts";
import { attributeBacklog } from "./evidence.ts";
import { decodeForgeCache } from "./forge-cache.ts";
import { absolute, assetsText, backlogRows, forgeCacheBytes, type Saves } from "./host-files.ts";
import { policyContext, policyIdentity } from "./host-policy.ts";
import { BacklogIdentity } from "./identity.ts";
import { loadPlanEvidence, PlanReadError } from "./plans.ts";
import { backlogMicros } from "./timestamp.ts";

type Query = {
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  assets: string;
  repo: string;
  repoDir: string | undefined;
  plansDir: string | undefined;
  plan: string | undefined;
  ledger: string | undefined;
  now: string | undefined;
  /** Takes the cache writes of the ledger read, for the caller to run once it has answered. */
  saves: Saves;
  /** Rows the caller already read, instead of the ledger's. */
  rows?: () => ReturnType<typeof backlogRows>;
};

type LoadedBacklog = Pick<ReturnType<typeof admitBacklogConfig>, "prefs" | "global"> & {
  evidence: ReturnType<typeof attributeBacklog>;
  identity: BacklogIdentity;
  plan: string | undefined;
  priorityEnabled: boolean;
  now: number;
};

export function loadBacklog(
  query: Query,
  onPlanError: (error: PlanReadError, enabled: boolean) => never,
): LoadedBacklog {
  const assets = absolute(query.cwd, query.assets);
  const dir = dirname(assets);
  const config = admitBacklogConfig(assetsText(assets));
  const now = query.now === undefined ? Date.now() * 1000 : backlogMicros(query.now, true);
  if (now === null) deferNow("backlog clock needs Python");
  const cache = decodeForgeCache(
    forgeCacheBytes(join(dir, ".forge-states.json")),
    now,
    config.prefs.forgeCacheTtlSeconds,
  );
  const identity = new BacklogIdentity(
    query.repo,
    config.aliases,
    cache.states.map(({ repo, number, state, fresh }) => ({ repo, number, state, fresh })),
  );
  const ledger = absolute(query.cwd, query.ledger ?? join(dir, "ledger.jsonl"));
  const plans = loadPlanEvidence(
    query.cwd,
    query.plansDir ?? join(dir, "plans"),
    query.plan,
    identity,
    config.planDefaults,
    config.prefs.forgeBatchSize,
    query.env,
  );
  const context = policyContext(
    absolute(query.cwd, query.repoDir ?? query.cwd),
    query.env,
    query.repoDir !== undefined,
  );
  const raw = context.fields.get("Priority");
  const local = raw === undefined ? config.global : config.project(raw);
  const binding =
    raw === undefined
      ? { repo: null, forge: null }
      : policyIdentity(context, identity, config.aliases);
  const { target, forgeTarget } = identity;
  const { prefs, global } = config;
  const priorityEnabled = itemConfig(
    target,
    forgeTarget ?? "",
    binding.repo,
    binding.forge,
    local,
    global,
  ).enabled;
  if (plans instanceof PlanReadError) onPlanError(plans, priorityEnabled);
  const evidence = attributeBacklog(
    query.rows ?? (() => backlogRows(ledger, query.env, query.saves)),
    {
      ...config,
      repo: query.repo,
      now,
      cache,
      policy: { ...binding, config: local },
      plans,
    },
  );
  return { evidence, identity, plan: plans.name, priorityEnabled, prefs, global, now };
}
