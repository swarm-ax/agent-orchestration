// `_quality_item_owners`: the one thread that owns each plan item, for thread-less quality events.
import { createHash } from "node:crypto";
import { join } from "node:path";

import { plansEntries } from "../commands/board/sandbox.ts";
import { aliasRepo, repoKey, type Aliases } from "../commands/landing/identity.ts";
import { forgeRepo, ownedPlan, planSlugs } from "../commands/plans/owner-view.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { deferNow, positiveIntPref } from "./types.ts";

export type Owners = ReadonlyMap<string, string>;
export type OwnerSource = { folder: string; assets: YamlMap; text?: string };
type RefRepos = ReadonlyMap<string, string | null>;
type Found = Map<string, Set<string>>;

export const ownerKey = (repo: string, label: string): string => JSON.stringify([repo, label]);

export const canonRepo = (value: unknown, aliases: Aliases): string | null => {
  const name = aliasRepo(value, aliases);
  return name !== null && name !== "" && name !== "unknown" ? name : null;
};

function addPlan(
  plan: NonNullable<ReturnType<typeof ownedPlan>>,
  aliases: Aliases,
  refRepos: RefRepos,
  found: Found,
): void {
  const { thread, repo: named, snapshotRepo } = plan;
  const owner = createHash("sha256").update(thread, "utf8").digest("hex");
  const repo = canonRepo(named === undefined ? snapshotRepo : repoKey(named), aliases);
  for (const item of plan.items) {
    const scopes: [string | null, string][] = item.labels.map((label) => [
      repo,
      cleanRef(label) ?? "item",
    ]);
    for (const issue of item.issues) {
      const of = issue.named === undefined ? repo : canonRepo(repoKey(issue.named), aliases);
      scopes.push([of, `#${issue.number}`], [of, `PR-${issue.number}`]);
    }
    for (const [itemRepo, label] of scopes) {
      const scoped = itemRepo ?? refRepos.get(label);
      if (scoped === null || scoped === undefined) continue;
      const key = ownerKey(scoped, label);
      const owners = found.get(key);
      if (owners === undefined) found.set(key, new Set([owner]));
      else owners.add(owner);
    }
  }
}

function itemOwners(
  source: OwnerSource,
  names: readonly string[],
  aliases: Aliases,
  refRepos: RefRepos,
): Owners {
  const fallback = preference(source.assets, "board.default_repo");
  const defaultRepo = typeof fallback === "string" ? forgeRepo(fallback) : undefined;
  const maxChars = positiveIntPref(
    source.text,
    "thread_id_max_chars",
    preference(source.assets, "board.thread_id_max_chars"),
    200,
  );
  const listed = new Set(names);
  const found: Found = new Map();
  for (const slug of planSlugs(names)) {
    const path = join(source.folder, "plans", `${slug}.md`);
    let plan: ReturnType<typeof ownedPlan>;
    try {
      plan = ownedPlan(path, listed.has(`${slug}.threads.json`), maxChars, defaultRepo);
    } catch {
      return deferNow("plan owners need Python");
    }
    if (plan !== undefined) addPlan(plan, aliases, refRepos, found);
  }
  const unique = new Map<string, string>();
  found.forEach((owners, key) => {
    if (owners.size === 1) owners.forEach((owner) => unique.set(key, owner));
  });
  return unique;
}

/** Plans are read only when a thread-less event needs an owner; a `plans` that is no folder defers. */
export function planOwners(
  source: OwnerSource,
  events: readonly { readonly thread: boolean; readonly item: boolean }[],
  aliases: Aliases,
  refRepos: RefRepos,
): Owners {
  if (events.length === 0) return new Map();
  const names = plansEntries(join(source.folder, "plans"));
  if (names === undefined || !events.some((event) => !event.thread && event.item)) return new Map();
  return itemOwners(source, names, aliases, refRepos);
}
