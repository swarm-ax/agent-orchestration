import { text, type Flags } from "./argv.ts";
import { rankQuery } from "./capped-rank.ts";
import { badPairs, parseRung, type SelectInputs } from "./inputs.ts";
import { rankLadder } from "./ladder-rank.ts";
import { ledgerLines } from "./ledger-lines.ts";
import { heldItem, selectHold } from "./select-holds.ts";
import { loadSelectHost, type SelectHost } from "./select-host.ts";
import { queryForm } from "./select-options.ts";
import { checkSelectionPlan, requireNoOwnerDecision } from "./selection-plan.ts";
import {
  action,
  deferNow,
  handled,
  type RoutingEnv,
  type RoutingResult,
  type SelectContext,
} from "./types.ts";

type Query = {
  pairs: string[];
  inputs: SelectInputs | undefined;
  context: SelectContext;
  paths: string[];
};

function ladder(flags: Flags, host: SelectHost, env: RoutingEnv, { pairs, context }: Query) {
  const current = flags.has("--current") ? parseRung(text(flags, "--current")) : undefined;
  if (
    flags.has("--phase") !== (current !== undefined) ||
    flags.has("--current") !== (current !== undefined)
  )
    deferNow("phase and current required");
  if (host.assets.has("preferences") || host.rows.length || host.unranked.length)
    deferNow("orchestrator identity needs Python");
  const ignored = ["--complexity", "--risk"].filter((key) => flags.has(key));
  const result = rankLadder(
    {
      coordination: text(flags, "--coordination"),
      risk: text(flags, "--risk"),
      ignored,
      pairs,
      current,
      // No ledger row, so every instance is free.
      capsCounted: true,
    },
    env,
    context.harness,
    host,
  );
  const rule = text(flags, "--surface-rule");
  const surface = ["bounded-work", "harness"].includes(rule) ? "subagent" : "conversation";
  return handled(0, [
    ...(rule ? [`surface: ${surface} (${rule})`] : []),
    ...result.lines,
    ...ledgerLines(host),
    action(result.act),
  ]);
}

function implementer(flags: Flags, host: SelectHost, env: RoutingEnv, query: Query) {
  const ref = text(flags, "--ref");
  const call = {
    ref,
    context: { ...query.context, actionAssets: text(flags, "--assets") || undefined },
    trackedImplementer: true as const,
    adjudicated: true as const,
  };
  const at = heldItem(call, host, env);
  const held = selectHold(call, host, env, at);
  if (held.hold !== undefined) {
    if (env.ledgerPath !== undefined) deferNow("custom ledger on cap");
    return handled(3, [...held.advisories, action(held.hold)]);
  }
  const pick = rankQuery(
    {
      available: query.pairs,
      implementer: "",
      complexity: text(flags, "--complexity"),
      risk: text(flags, "--risk"),
      capsCounted: true,
    },
    ref,
    host,
    query.context.harness,
    env,
  );
  return handled(0, [...held.advisories, ...pick.notes, ...ledgerLines(host), action(pick.action)]);
}

export function selectQuery(
  flags: Flags,
  query: Query,
  env: RoutingEnv,
  owner: import("./owner-result.ts").OwnerOutput,
): RoutingResult | undefined {
  const form = queryForm(flags, env);
  if (
    !form ||
    !query.inputs ||
    query.paths.length ||
    !query.pairs.length ||
    badPairs(query.pairs).length
  )
    return;
  const ref = text(flags, "--ref");
  const host = loadSelectHost(
    env,
    "",
    (early) => {
      if (form === "plan") checkSelectionPlan(early, env, owner, text(flags, "--plan"), ref, true);
      else requireNoOwnerDecision(early, owner, ref);
    },
    {
      inputs: query.inputs,
      untracked: { harness: query.context.harness, query: true },
    },
  );
  if (host.pendingDefer !== undefined) deferNow(host.pendingDefer);
  if (env.env.AO_LEDGER_CACHE !== "0" && host.pending.length) deferNow("selection cache update");
  if (host.journal.readFile(host.ledger + ".gates.json").kind !== "absent")
    deferNow("query needs a gate update");
  const result =
    form === "ladder" ? ladder(flags, host, env, query) : implementer(flags, host, env, query);
  if (!host.journal.verify()) deferNow("query inputs changed");
  return result;
}
