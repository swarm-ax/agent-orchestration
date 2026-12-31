// Which offers may review an author (`orch_review_policy.py`), and the `replaces:` tie break of
// `orch_ranking.py`.
import { independent, sameModel } from "../commands/review/entry.ts";
import { strip } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import type { Row } from "./rank.ts";

type Model = models.CatalogModel;

/** 1 other family, 2 other model of the author's family, 3 the author's model, else not eligible. */
export function stageOf(author: Model, model: Model): 1 | 2 | 3 | undefined {
  if (independent(author, model)) return models.family(author) === models.family(model) ? 2 : 1;
  return sameModel(author, model) ? 3 : undefined;
}

/** `replaces:` successors by predecessor id. */
function predecessors(catalog: models.Catalog): Map<string, string> {
  const found = new Map<string, string>();
  const list = catalog.get("models");
  for (const model of Array.isArray(list) ? list : []) {
    if (!(model instanceof Map)) continue;
    const [id, old] = [model.get("id"), model.get("replaces")];
    if (typeof id === "string" && typeof old === "string" && strip(old) !== "")
      found.set(id, strip(old));
  }
  return found;
}

/** `_apply_superseded_tie_break`: a successor wins when the key up to the score ties. */
export function supersede(catalog: models.Catalog, rows: Row[]): void {
  const older = predecessors(catalog);
  const bucket = (row: Row) =>
    [Number(row.demoted === true), ...row.key.slice(0, 5), ...row.key.slice(6, -2)].join();
  const beaten = new Map<string, Set<string>>();
  for (const row of rows) {
    const seen = new Set([row.id]);
    let current = row.id;
    for (let old = older.get(current); old !== undefined && !seen.has(old);) {
      beaten.set(old, (beaten.get(old) ?? new Set()).add(bucket(row)));
      seen.add(old);
      current = old;
      old = older.get(current);
    }
  }
  const lost = rows.filter((row) => beaten.get(row.id)?.has(bucket(row)) === true);
  for (const row of lost) row.key.splice(-2, 1, 1);
}

export function sameFamily(stage: 1 | 2 | 3, native: boolean, rt: string): string[] {
  if (stage === 2 && !native)
    return [
      `[note] same-family review: no different-family candidate meets ${rt}; using a different model with fresh context.`,
    ];
  if (stage !== 3) return [];
  const because = native ? "" : `no other model meets ${rt}; `;
  return [
    `[note] same-family review (same-model, fresh context): ${because}using the implementer's model in a fresh context.`,
  ];
}

/** `_ranking_routes`: among tied routes to one model, an exact spelling takes the earlier place. */
export function preferExactRoutes(rows: Row[]): void {
  const tied = new Map<string, number[]>();
  for (const [at, row] of rows.entries()) {
    const route = `${row.provider}\n${row.id}\n${row.key.join(",")}`;
    tied.set(route, [...(tied.get(route) ?? []), at]);
  }
  for (const places of tied.values()) {
    const ranked = places.map((at) => rows[at] as Row);
    ranked.sort((a, b) => Number(a.suffix === true) - Number(b.suffix === true));
    places.forEach((at, index) => {
      rows[at] = ranked[index] as Row;
    });
  }
}
