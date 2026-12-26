import { dirname, join } from "node:path";

import { deferNow } from "../commands/shared/result.ts";
import { admitBacklogConfig } from "./config.ts";
import { attributeBacklog } from "./evidence.ts";
import { decodeForgeCache } from "./forge-cache.ts";
import { absolute, assetsText, backlogRows, names, optional } from "./host-files.ts";
import { policyContext, policyIdentity } from "./host-policy.ts";
import { BacklogIdentity } from "./identity.ts";
import { backlogMicros } from "./timestamp.ts";

type Query = {
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  assets: string;
  repo: string;
  repoDir: string | undefined;
  plansDir: string | undefined;
  ledger: string | undefined;
  now: string | undefined;
};

type LoadedBacklog = {
  evidence: ReturnType<typeof attributeBacklog>;
  identity: BacklogIdentity;
  policy: NonNullable<Parameters<typeof attributeBacklog>[1]["policy"]>;
  prefs: ReturnType<typeof admitBacklogConfig>["prefs"];
  global: ReturnType<typeof admitBacklogConfig>["global"];
  now: number;
};

export function loadBacklog(query: Query): LoadedBacklog {
  const assets = absolute(query.cwd, query.assets);
  const dir = dirname(assets);
  const plans = absolute(query.cwd, query.plansDir ?? join(dir, "plans"));
  if (names(plans).some((name) => name.endsWith(".md") && !name.endsWith(".log.md")))
    deferNow("backlog plans need Python");
  const config = admitBacklogConfig(assetsText(assets));
  const now = query.now === undefined ? Date.now() * 1000 : backlogMicros(query.now, true);
  if (now === null) deferNow("backlog clock needs Python");
  const identity = new BacklogIdentity(query.repo, config.aliases, []);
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
  const policy = { ...binding, config: local };
  const cache = decodeForgeCache(
    optional(join(dir, ".forge-states.json")),
    now,
    config.prefs.forgeCacheTtlSeconds,
  );
  const ledger = absolute(query.cwd, query.ledger ?? join(dir, "ledger.jsonl"));
  const { aliases, routes, prefs, global } = config;
  const evidence = attributeBacklog(backlogRows(ledger), {
    aliases,
    routes,
    prefs,
    global,
    repo: query.repo,
    now,
    cache,
    policy,
  });
  return { evidence, identity, policy, prefs, global, now };
}
