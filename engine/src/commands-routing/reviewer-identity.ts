// Which offers may review an author (`orch_review_policy.py`), and the `replaces:` tie break of
// `orch_ranking.py`. A routed or compound model name is left to Python.
import { strip, type YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import * as models from "../reviewer-selection/entry.ts";
import type { Row } from "./rank.ts";
import { deferNow } from "./types.ts";

type Model = models.CatalogModel;

const PLAIN = pythonRegex(String.raw`^[a-z0-9._ -]+\Z`);
const JOINED = pythonRegex(" (and|with) ");
const SEPARATORS = pythonRegex("[._ -]+");
const DATED = pythonRegex(String.raw`(-(latest|20\d\d-?\d\d-?\d\d))+\Z`);
/** The model's id and then its aliases, which every identity check reads. */
function listed(model: Model): YamlValue[] {
  const names: YamlValue[] = [model.get("id") ?? null];
  const aliases = model.get("aliases");
  if (Array.isArray(aliases)) for (const alias of aliases) names.push(alias);
  return names;
}

/** `_identity_keys` of a model with plain names; a routed or compound one is Python's. */
function identity(model: Model): Set<string> {
  const keys = new Set<string>();
  const aliases = model.get("aliases") ?? null;
  if (model.get("coordinator") === true || !models.truthy(model.get("id"))) return keys;
  if (aliases !== null && !Array.isArray(aliases)) return keys;
  const names = listed(model);
  names.push(model.get("name") ?? null);
  for (const raw of names) {
    if (raw !== null && typeof raw !== "string") return new Set();
    if (raw === null || raw === "") continue;
    const name = strip(raw).toLowerCase();
    if (!PLAIN.test(name) || JOINED.test(name)) deferNow("model identity needs Python");
    const key = name.split(SEPARATORS).join("-").replace(DATED, "");
    if (key === "") return new Set();
    keys.add(key);
  }
  return keys;
}

function spellings(model: Model): string[] {
  const names: string[] = [];
  for (const name of listed(model)) if (typeof name === "string" && name !== "") names.push(name);
  return names;
}

/** 1 other family, 2 other model of the author's family, 3 the author's model, else not eligible. */
export function stageOf(author: Model, model: Model): 1 | 2 | 3 | undefined {
  const [mine, theirs] = [models.family(author), models.family(model)];
  if (mine === undefined || theirs === undefined) return undefined;
  const [left, right] = [identity(author), identity(model)];
  if (left.size === 0 || right.size === 0) return undefined;
  if (mine === theirs && author.get("id") === model.get("id")) return 3;
  if ([...left].some((key) => right.has(key))) return undefined;
  if (mine !== theirs) return 1;
  const normed = (m: Model) => spellings(m).map((s) => `-${models.norm(s)}-`);
  const within = normed(author).some((a) =>
    normed(model).some((b) => a.includes(b) || b.includes(a)),
  );
  const vouched = [author, model].every((m) => m.get("_review_vouched") !== false);
  return vouched && !within ? 2 : undefined;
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
