// `orch_instance_limits.py`: which items hold a slot of a provider instance, by the ledger. Reads only.
import { compareCodePoints } from "../commands-ledger/history-shared.ts";
import { aliasRepo, repoAliases } from "../commands/landing/identity.ts";
import { entryRole, ledgerRefKey } from "../commands/review/ledger-fields.ts";
import { stampOf } from "../outcomes/dates.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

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
    const [repo, key, role] = [
      aliasRepo(row.repo, aliases) ?? "",
      ledgerRefKey(ref),
      entryRole(row),
    ];
    const age = host.now.ms * 1000 - (stampOf(row.ts) ?? Number.NaN);
    if (repo === "" || key === null || key === "" || !ROLES.includes(role)) continue;
    if (!(age >= 0 && age < DAY_MICROS)) continue;
    const item = itemKey(repo, key, role);
    if (event !== "select") active.delete(item);
    else active.set(item, { row, occupant: { repo, ref: ref as string, role: role as string } });
  }
  return active;
}

/** The instance a receipt holds; one from before `provider_instance` names only its provider. */
export function instanceOf(
  { provider_instance: instance, provider }: Active["row"],
  host: SelectHost,
  poolId: (provider: string) => string,
): string | undefined {
  if (typeof instance === "string") return instance;
  if (typeof provider !== "string") return undefined;
  const id = poolId(provider);
  const pools = host.assets.get("providers");
  // Another harness may give this name to a pool, and the ranking view has dropped its aliases.
  if (!Array.isArray(pools) || !pools.some((pool) => pool instanceof Map && pool.get("id") === id))
    deferNow("an old receipt names an unknown provider");
  return id;
}

export const inOrder = (a: Occupant, b: Occupant): number =>
  compareCodePoints(a.repo, b.repo) ||
  compareCodePoints(a.ref, b.ref) ||
  compareCodePoints(a.role, b.role);
