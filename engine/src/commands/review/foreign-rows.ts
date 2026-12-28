// #617 RR-1: a same-ref row of another project that Python's admission provably leaves out. Python
// judges projects by identity projection, and commits shared with the checkout make it hold; only a
// bare local label with no such evidence is admitted here. Every other shape stays Python's.
import { aliasRepo, repoKey, validRepoName, type Aliases } from "../landing/identity.ts";

interface Fields {
  get(key: string): unknown;
  keys(): Iterable<unknown>;
}

const EVENTS = ["review-round", "self-review", "select", "complete", "dispatch-check"];
// No commit, shadow, link, obligation or cap field: an unknown key is evidence Python might read.
const KEYS = (
  "event repo ref ref_identity run_id role provider model effort result complexity risk ts " +
  "skill_version host_id idempotency_key"
).split(" ");

const isFields = (value: unknown): value is Fields => value instanceof Map;

/** Whether `row`'s stored identity is the local label of its own project, or absent. */
function ownLocal(row: Fields, repo: string, label: string): boolean {
  if (![...row.keys()].includes("ref_identity")) return true;
  const id = row.get("ref_identity");
  return (
    isFields(id) &&
    [...id.keys()].length === 4 &&
    id.get("version") === 1 &&
    id.get("kind") === "local" &&
    id.get("namespace") === repo &&
    id.get("local_id") === label
  );
}

/** The row's project when nothing but its label links it to another one, else undefined. */
export function isolatedProject(row: Fields, label: string): string | undefined {
  const repo = row.get("repo");
  if (typeof repo !== "string" || !validRepoName(repo)) return undefined;
  // A numbered or qualified label can name a forge item, which Python compares across projects.
  if (/[#/]|^(?:pr[-_ ]*)?\d+$/i.test(label) || row.get("ref") !== label) return undefined;
  const event = row.get("event");
  if (typeof event !== "string" || !EVENTS.includes(event)) return undefined;
  for (const key of row.keys())
    if (typeof key !== "string" || !KEYS.includes(key)) return undefined;
  return ownLocal(row, repo, label) ? repo : undefined;
}

/** Whether `other`, as `isolatedProject` read it, can be neither `repo` nor another name for it. */
export function disjointFrom(other: string | undefined, repo: string, aliases: Aliases): boolean {
  if (other === undefined) return false;
  const name = (value: string) => repoKey(aliasRepo(value, aliases) ?? value).toLowerCase();
  return name(other) !== name(repo);
}
