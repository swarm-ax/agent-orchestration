import { numericFloor, authorFloor, type Catalog } from "../reviewer-selection/entry.ts";
import type { Row } from "./rank.ts";
import { stageOf } from "./reviewer-identity.ts";
import type { implementerOffers, RankCall } from "./reviewer-rank.ts";
import { deferNow } from "./types.ts";

// Only a failed high-risk reviewer search reaches exhausted_tier_candidates. It reads
// grants before quota, in discovery order, after the implementer's ordinary grant notes.
export function previewNotes(
  input: ReturnType<typeof implementerOffers>,
  author: Row,
  call: RankCall,
  catalog: Catalog,
): void {
  const { previewGrants, scan, assets, floor } = input;
  if (!previewGrants.some((entry) => entry.notes.some((note) => !scan.granted.has(note)))) return;
  const required = numericFloor(
    authorFloor(catalog, assets, author.model, call.risk, call.complexity),
  );
  if (required < floor) deferNow("reviewer preview below the implementer floor");
  for (const row of scan.rows) {
    if (
      row.rated.some(([, score]) => score >= required) &&
      stageOf(author.model, row.model) !== undefined
    )
      return;
  }
  for (const { model, notes } of previewGrants) {
    if (stageOf(author.model, model) !== undefined)
      for (const note of notes) scan.granted.add(note);
  }
}
