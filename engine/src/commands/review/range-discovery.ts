import type { YamlMap } from "../../core/yaml.ts";
import {
  discovery,
  families,
  reviewOffers,
  reviewerFloor,
  usableModels,
  type Catalog,
  type Now,
} from "../../reviewer-selection/entry.ts";
import { aliasRepo, type Aliases } from "../landing/identity.ts";
import { reviewEntries } from "./ledger-read.ts";
import { truthy, type Row } from "./projection.ts";
import { Defer } from "./report-text.ts";

type Input = {
  readonly args: Row;
  readonly policy: unknown;
  readonly assets: YamlMap;
  readonly now: () => Now;
  readonly path: string;
  readonly effective: Row;
  readonly names: ReadonlySet<string>;
  readonly aliases: Aliases;
  readonly match: (row: Row, hit: boolean) => boolean;
};

const SELECTIONS = ["select-floor", "select-receipt", "select"];

function scopeRows(input: Input): YamlMap[] {
  const rows: YamlMap[] = [];
  for (const [, row] of reviewEntries(input.path, { events: SELECTIONS, strict: true })) {
    if (row.get("role") !== "reviewer") continue;
    const repo = aliasRepo(row.get("repo"), input.aliases);
    const hit = repo !== null && input.names.has(repo) && row.get("ref") === input.effective.ref;
    if (!input.match(row as unknown as Row, hit)) continue;
    const scope: YamlMap = new Map();
    for (const key of ["role", "complexity", "base", "head"]) {
      const value = row.get(key);
      if (typeof value === "string") scope.set(key, value);
      else if (value !== undefined && value !== null)
        throw new Defer("non-text reviewer selection scope");
    }
    rows.push(scope);
  }
  return rows;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** _range_same_family_allowed: the effective range supplies one reviewer floor for both authors. */
export function rangeDiscovery(input: Input): (authorFamily: string, catalog: Catalog) => boolean {
  const available = discovery({
    reviewDiscovery: input.args.review_discovery,
    available: input.args.available,
  });
  if (!truthy(input.policy) || available === undefined || available.length === 0) return () => true;
  let eligible: ReadonlySet<string> | undefined;
  return (authorFamily, catalog) => {
    if (eligible === undefined) {
      const { assets, offers, poolId, models } = reviewOffers(catalog, input.assets, available);
      const { base, head } = input.effective;
      const candidates =
        input.policy === "strict"
          ? models
          : usableModels(
              catalog,
              assets,
              offers,
              input.now(),
              reviewerFloor(catalog, input.assets, input.args.implementer, {
                risk: "high",
                base: text(base),
                head: text(head),
                rows: scopeRows(input),
              }),
              poolId,
            );
      eligible = families(candidates);
    }
    return [...eligible].every((family) => family === authorFamily);
  };
}
