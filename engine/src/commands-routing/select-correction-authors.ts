import { orchCommand, type LandArgs } from "../commands/landing/command.ts";
import { PyValueError } from "../commands/landing/forge/errors.ts";
import { aliasRepo, repoAliases } from "../commands/landing/identity.ts";
import type { Target } from "../commands/landing/ports.ts";
import {
  AUTH_EVENTS,
  type Authors,
  collectAuthors,
  correctionSelectionAction,
} from "../commands/review/node-correction-authors.ts";
import * as rev from "../commands/review/node-round-adapters.ts";
import { pyRepr } from "../core/entry.ts";
import * as models from "../reviewer-selection/entry.ts";
import { viewed } from "./reviewer-view.ts";
import { deferNow, type Replay } from "./select-correction-policy.ts";

export function correctionActionArgs({ call, env, range }: Replay, ref: string): LandArgs {
  return {
    ref,
    current_harness: call.context.actionHarness,
    assets: call.context.actionAssets,
    catalog: call.context.actionCatalog,
    ledger: env.ledgerPath,
    risk: call.risk,
    base: range.base,
    head: range.head,
    implementer: call.implementer,
    complexity: call.complexity,
    run_id: call.runId,
  };
}

export function correctionAuthors(
  input: Replay,
  git: rev.Git,
  repo: string,
  spend: rev.Row,
): Authors {
  const { host, root, call, range } = input;
  const aliases = repoAliases(host.assets);
  const ref = rev.capRefKey(call.ref);
  return collectAuthors({ root }, git, spend, range.base, range.head, (contains) =>
    host.rows.filter(
      (row) =>
        AUTH_EVENTS.includes(String(row["event"])) &&
        contains(row["head"]) &&
        aliasRepo(row["repo"], aliases) === repo &&
        rev.capRefKey(row["ref"]) === ref,
    ),
  );
}

export function canonicalAuthor(input: Replay, primary: string): string {
  const model = models.resolveImplementer(input.host.catalog, primary)?.get("id");
  return typeof model === "string" ? model : primary;
}

export function recoverSelection(
  input: Replay,
  git: rev.Git,
  repo: string,
  spend: rev.Row,
): string {
  const { call, root, host, range } = input;
  // When select omitted its run ID, Python prints the next free ID for this exact head.
  const used = new Set<string | undefined>();
  for (const row of host.rows)
    if (["select-receipt", "dispatch-check", "select"].includes(String(row["event"])))
      used.add(rev.runKey(row["run_id"]));
  let sequence = 1;
  while (used.has(`review-${range.head}-${sequence}`)) sequence++;
  const id = `review-${range.head}-${sequence}`;
  const a = {
    ...correctionActionArgs(input, call.ref),
    available: (call.discovery ?? call.available).join(","),
  };
  const primary = canonicalAuthor(input, correctionAuthors(input, git, repo, spend).primary);
  const { setup, select } = correctionSelectionAction(
    { a, root, repo },
    call.ref,
    range.base,
    range.head,
    primary,
    id,
  );
  return `${setup}run ${select}`;
}

export function filterCorrectionAuthors(
  input: Replay,
  names: ReadonlySet<unknown>,
  repo: string,
  options: ReturnType<typeof rev.reviewOptions>,
  target: Target,
): readonly string[] {
  const { call, host, range } = input;
  const { catalog, now } = host;
  const { assets, shared, poolId } = viewed(host.assets, host.rows);
  const discovery = (call.discovery ?? call.available).map(shared);
  const authors = Array.from(names, (name) => {
    if (typeof name !== "string") return deferNow("correction author is not a model name");
    const model = models.resolveImplementer(catalog, name);
    if (model === undefined)
      throw new PyValueError(`restore model ${pyRepr(name)} in the catalog and run orch.py check`);
    return model;
  });
  const floor = models.authorFloor(catalog, assets, call.implementer, call.risk, call.complexity);
  const exposed = models.families(models.exposedModels(catalog, assets, discovery));
  const usable = models.families(
    models.usableModels(catalog, assets, discovery, now, floor, poolId),
  );
  range.families = [...exposed].sort();
  range.usable = [...usable].sort();
  const families = models.families(authors);
  const offered = families.size === 1 ? exposed : new Set([...exposed, ...families]);
  const active = families.size === 1 ? usable : new Set([...usable, ...families]);
  const required = call.risk === "high" && options.cross_family_high_risk;
  const explicit = rev.explicitCrossFamily(target.policy);
  const blocked = new Set(
    [...families].filter(
      (name) => !rev.sameFamilyAllowed(required, options, explicit, offered, name, active),
    ),
  );
  const available = call.available.filter((pair) =>
    (models.exposedModels(catalog, assets, [shared(pair)]) ?? []).every(
      (model) =>
        !blocked.has(models.family(model) ?? "") &&
        authors.every((author) => rev.freshContextEligible(author, model)),
    ),
  );
  if (available.length !== 0) return available;
  const retry = orchCommand(
    correctionActionArgs(input, call.ref),
    "select",
    [
      "--role",
      "reviewer",
      "--final-review",
      "--repo",
      repo,
      "--repo-dir",
      input.root,
      "--ref",
      call.ref,
      "--available",
      "@available-models.txt",
    ],
    ["base", "head", "implementer", "complexity", "risk", "run_id", "assets", "catalog", "ledger"],
  );
  throw new PyValueError(
    `save offers including an independent reviewer in available-models.txt and run ${retry}`,
  );
}
