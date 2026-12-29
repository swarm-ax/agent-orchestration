// `orch_instance_limits.py`: which items hold a slot of a provider instance, by the ledger. Reads only.
import { compareCodePoints } from "../commands-ledger/history-shared.ts";
import { aliasRepo, repoAliases } from "../commands/landing/identity.ts";
import { entryRole, ledgerRefKey } from "../commands/review/ledger-fields.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { HARNESS_ID } from "../host/text.ts";
import { stampOf } from "../outcomes/dates.ts";
import { assetsOf } from "./quota-hold-inputs.ts";
import { viewed } from "./reviewer-view.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

const DAY_MICROS = 24 * 3600 * 1e6;
const ROLES: readonly unknown[] = ["implementer", "reviewer", "orchestrator"];

export type Occupant = { repo: string; ref: string; role: string };

export const itemKey = (repo: unknown, ref: unknown, role: unknown): string =>
  JSON.stringify([repo, ref, role]);

type Active = { row: SelectHost["rows"][number]; occupant: Occupant };

/** `_active_selections`: the last `select` of each item in a day that nothing closed. */
export function activeSelections(host: SelectHost): Map<string, Active> {
  const aliases = repoAliases(host.assets);
  const active = new Map<string, Active>();
  for (const row of host.rows) {
    const { event, ref } = row;
    if (event !== "select" && event !== "complete" && event !== "instance-hold") continue;
    const repo = aliasRepo(row.repo, aliases) ?? "";
    const [key, role] = [ledgerRefKey(ref), entryRole(row)];
    const age = host.now.ms * 1000 - (stampOf(row.ts) ?? Number.NaN);
    if (repo === "" || key === null || key === "" || !ROLES.includes(role)) continue;
    if (!(age >= 0 && age < DAY_MICROS)) continue;
    const item = itemKey(repo, key, role);
    if (event !== "select") active.delete(item);
    else active.set(item, { row, occupant: { repo, ref: ref as string, role: role as string } });
  }
  return active;
}

/** Resolves the provider of a receipt from before `provider_instance`, as no harness's caller. */
export function legacyPoolId(host: SelectHost, env: RoutingEnv): (provider: string) => string {
  // The ranking view has dropped the aliases of the other harnesses. Check refuses an ambiguous one.
  const { map } = assetsOf(host, env);
  flattenAliases(map);
  return viewed(map, []).poolId;
}

export const inOrder = (a: Occupant, b: Occupant): number =>
  compareCodePoints(a.repo, b.repo) ||
  compareCodePoints(a.ref, b.ref) ||
  compareCodePoints(a.role, b.role);

// Only direct pool names are admitted, so no harness has to be
// inferred to resolve its private aliases. Check the union for ambiguous names.
export function flattenAliases(assets: YamlMap): void {
  const providers = assets.get("providers");
  for (const pool of Array.isArray(providers) ? providers : []) {
    if (!(pool instanceof Map)) continue;
    const aliases = pool.get("aliases");
    if (!(aliases instanceof Map)) continue;
    const all: YamlValue[] = [];
    aliases.forEach((group, name) => {
      if (!HARNESS_ID.test(name) || !Array.isArray(group)) deferNow("provider aliases by harness");
      for (const alias of group) {
        if (typeof alias !== "string") deferNow("invalid provider alias");
        all.push(alias);
      }
    });
    pool.set("aliases", all);
  }
}
