// The advisories `retro-check` prints for recurring friction signatures of the whole ledger, with
// their trend per skill version (orch_retro_clusters.py).
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import type { Row } from "./ledger.ts";

const MIN_SAMPLES = 3;
const MIN_COUNT = 2;
const SHOWN = 3;
const TOKEN = String.raw`[a-z0-9][a-z0-9._/-]{0,159}`;
/** `valid_signature`. */
const SIGNATURE = pythonRegex(String.raw`^${TOKEN}:${TOKEN}:${TOKEN}\Z`);
const VERSION = pythonRegex(String.raw`^([0-9]+)\.([0-9]+)\.([0-9]+)\Z`);
const ASCII = pythonRegex(String.raw`^[\x00-\x7f]*\Z`);
const PRINTABLE = pythonRegex(String.raw`^[\x20-\x7e]+\Z`);

type Cell = { version: number[]; count: number; total: number };
type Hits = { count: number; repos: Set<string>; versions: Map<string, number> };

/** `_shown(signature, 120)`. */
const shown = (text: string): string => (text.length <= 120 ? text : `${text.slice(0, 119)}…`);

/** `_version`, normalized as Python's integers compare. */
function versionOf(row: Row): string | undefined {
  const text = row["skill_version"];
  if (typeof text !== "string") return undefined;
  if (!ASCII.test(text)) deferNow("a skill version needs Python");
  const match = VERSION.exec(text);
  // Longer parts are past an exact number, and `_shown` cuts the text at 20.
  if (match !== null && text.length > 18) deferNow("a skill version needs Python");
  return match?.slice(1).map(Number).join(".");
}

function repoOf(row: Row): string | undefined {
  const repo = row["repo"];
  if (typeof repo !== "string" || repo === "" || repo === "unknown") return undefined;
  if (!ASCII.test(repo)) deferNow("a signature repository needs Python");
  return PRINTABLE.test(repo) ? repo : undefined;
}

/** The identity a repeated row shares: its key, else what it records. */
function identityOf(row: Row): string {
  const key = row["idempotency_key"];
  if (typeof key === "string" && key !== "") return JSON.stringify([row["event"], key]);
  const names = ["event", "signature", "repo", "ref", "run_id", "ts"];
  const values = names.map((name) => row[name] ?? null);
  // Numbers and nested values compare as only Python does.
  if (values.some((value) => value !== null && typeof value !== "string"))
    deferNow("a signature row needs Python equality");
  return JSON.stringify(values);
}

const older = (a: Cell, b: Cell): number =>
  a.version.map((part, at) => part - (b.version[at] ?? 0)).find((gap) => gap !== 0) ?? 0;

/** `_trend`: the newest version against the nearest older one with enough selects. */
function trendOf(hits: Hits, totals: ReadonlyMap<string, number>): string {
  const cells = [...new Set([...hits.versions.keys(), ...totals.keys()])]
    .map((version): Cell => ({
      version: version.split(".").map(Number),
      count: hits.versions.get(version) ?? 0,
      total: totals.get(version) ?? 0,
    }))
    .sort(older);
  const now = cells.pop();
  const past = cells.findLast((cell) => cell.total >= MIN_SAMPLES);
  if (now === undefined || now.total < MIN_SAMPLES || past === undefined) return "insufficient";
  const change = now.count * past.total - past.count * now.total;
  const words = ["improved", "unchanged", "regressed"];
  return `${words[Math.sign(change) + 1]} ${past.version.join(".")} -> ${now.version.join(".")}`;
}

/** `format_advisories(cluster_signatures(rows))` over the ledger's rows in order. */
export function signatureAdvisories(rows: Iterable<Row>): string[] {
  const seen = new Set<string>();
  const totals = new Map<string, number>();
  const clusters = new Map<string, Hits>();
  for (const row of rows) {
    const { event, signature } = row;
    const signed = typeof signature === "string" && SIGNATURE.test(signature);
    if (event !== "select" && !(event === "friction" && signed)) continue;
    const identity = identityOf(row);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const version = versionOf(row);
    if (event === "select") {
      if (version !== undefined) totals.set(version, (totals.get(version) ?? 0) + 1);
      continue;
    }
    const name = signature as string;
    const hits = clusters.get(name) ?? { count: 0, repos: new Set(), versions: new Map() };
    clusters.set(name, hits);
    hits.count++;
    const repo = repoOf(row);
    if (repo !== undefined) hits.repos.add(repo);
    if (version !== undefined) hits.versions.set(version, (hits.versions.get(version) ?? 0) + 1);
  }
  const recurring = [...clusters]
    .filter(([, hits]) => hits.count >= MIN_COUNT)
    .sort(
      ([a, one], [b, two]) =>
        two.count - one.count || two.repos.size - one.repos.size || (a < b ? -1 : 1),
    );
  const lines = recurring
    .slice(0, SHOWN)
    .map(
      ([name, hits]) =>
        `advisory: signature ${shown(name)}: ${hits.count} deduplicated hit(s) ` +
        `across ${hits.repos.size} repo(s); ${trendOf(hits, totals)}`,
    );
  const more = recurring.length - SHOWN;
  if (more > 0) lines.push(`advisory: ${more} more recurring signature(s) not shown`);
  return lines;
}
