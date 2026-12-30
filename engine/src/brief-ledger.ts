import { recordedAt } from "./brief-ledger-time.ts";
import { normalizedAntibodyPath } from "./brief-paths.ts";
import { activeBriefLines, LedgerAccess } from "./commands-dispatch/brief-ledger-reader.ts";
import { JsonDecodeError } from "./commands/landing/forge/errors.ts";
import {
  isDict,
  isList,
  PyFloat,
  PyInt,
  pyJsonLoads,
  type PyJson,
  type PyObject,
} from "./commands/landing/forge/py-json.ts";
import { aliasRepo, type Aliases } from "./commands/landing/identity.ts";
import { ledgerRefKey } from "./commands/review/ledger-fields.ts";
import { strip } from "./core/yaml.ts";
import { retention } from "./host/ledger.ts";
import type { PathAntibody } from "./review-pack/antibodies.ts";

/** Supplied after launch admission. The compile stream itself cannot name a ledger. */
export type BriefLedger = {
  file: string;
  repo: string;
  aliases: Aliases;
  nowMs: number;
};

const events = ["select", "select-receipt", "review-round"];
const blocking = ["regression-vs-base", "security", "data-loss", "false-pass", "hang"];

function parseRow(line: string): PyObject | undefined {
  try {
    const row = pyJsonLoads(line, false, true);
    return isDict(row) ? row : undefined;
  } catch (error) {
    if (error instanceof JsonDecodeError) return undefined;
    throw error;
  }
}

function weightOf(raw: PyJson | undefined): number {
  if (typeof raw === "number") return raw;
  if (raw instanceof PyFloat) return raw.value;
  if (raw instanceof PyInt) return Number(raw.toString());
  return 0;
}

function pathsOf(row: PyObject): readonly PyJson[] | undefined {
  const raw = row.get("paths") ?? null;
  if (!isList(raw) || raw.length === 0) return undefined;
  return raw;
}

function project(
  row: PyObject,
  paths: readonly PyJson[],
  append: (item: PathAntibody) => void,
): void {
  const classes = row.get("finding_classes");
  if (!isDict(classes)) return;
  const recordedAtMs = recordedAt(row.get("ts"));
  if (recordedAtMs === undefined) return;
  const canonical = paths.map(normalizedAntibodyPath).filter(Boolean);
  const rawRef = row.get("ref");
  const ref = typeof rawRef === "string" && strip(rawRef) ? rawRef : "review";
  for (const kind of blocking) {
    const weight = weightOf(classes.get(kind));
    if (!Number.isFinite(weight) || weight <= 0) continue;
    const invariant = `Avoid ${kind} regression (from ${ref})`;
    for (const path of canonical) append({ path, invariant, weight, recordedAtMs });
  }
}

/** Scope rows before using either their paths or findings. */
function* repoRows(ledger: BriefLedger, repo: string): Generator<{ row: PyObject; size: number }> {
  for (const line of activeBriefLines(ledger.file, events)) {
    const row = parseRow(line);
    if (row !== undefined && aliasRepo(row.get("repo"), ledger.aliases) === repo)
      yield { row, size: line.length };
  }
}

/** The bridge reads the active JSONL only. */
export function recentPathAntibodies(ledger: BriefLedger, limit = 200): PathAntibody[] {
  if (!Number.isInteger(limit) || limit <= 0) return [];
  return projectLedger(ledger, limit);
}

function projectLedger(ledger: BriefLedger, limit: number): PathAntibody[] {
  const repo = aliasRepo(ledger.repo, ledger.aliases);
  if (repo === null || repo === "" || ledger.file === "") return [];
  const selected = new Map<string, { paths: readonly PyJson[]; size: number }>();
  const retain = retention();
  const items: PathAntibody[] = [];
  let added = 0;
  const append = (item: PathAntibody): void => {
    items[added++ % limit] = item;
  };
  try {
    for (const { row, size } of repoRows(ledger, repo)) {
      const event = row.get("event");
      const key = ledgerRefKey(row.get("ref"));
      const paths = pathsOf(row);
      if (event === "review-round") {
        const source = paths ?? (key === null ? undefined : selected.get(key)?.paths);
        if (source !== undefined) project(row, source, append);
      } else if ((event === "select" || event === "select-receipt") && key !== null && paths) {
        const nextSize = size + key.length;
        retain(nextSize - (selected.get(key)?.size ?? 0));
        selected.set(key, { paths, size: nextSize });
      }
    }
  } catch (error) {
    if (error instanceof LedgerAccess) return [];
    throw error;
  }
  const first = added < limit ? 0 : added % limit;
  return [...items.slice(first), ...items.slice(0, first)];
}
