import { closeSync } from "node:fs";

import { normalizedAntibodyPath } from "./brief-paths.ts";
import { JsonDecodeError } from "./commands/landing/forge/errors.ts";
import {
  isDict,
  PyFloat,
  PyInt,
  pyJsonLoads,
  type PyJson,
  type PyObject,
} from "./commands/landing/forge/py-json.ts";
import { aliasRepo, type Aliases } from "./commands/landing/identity.ts";
import { linesOf, openSegment, type ReadFailure } from "./commands/ledger/reader.ts";
import { ledgerRefKey } from "./commands/review/ledger-fields.ts";
import { deferNow } from "./commands/shared/result.ts";
import { strip } from "./core/yaml.ts";
import { retention } from "./host/ledger.ts";
import { pythonRegex } from "./parity/regex.ts";
import type { PathAntibody } from "./review-pack/antibodies.ts";
import { parseInstant } from "./supervision/text.ts";

/** Supplied after launch admission. The compile stream itself cannot name a ledger. */
export type BriefLedger = {
  file: string;
  repo: string;
  aliases: Aliases;
  nowMs: number;
};

const events = ["select", "select-receipt", "review-round"];
const blocking = ["regression-vs-base", "security", "data-loss", "false-pass", "hang"];
const limit = 200;

// The ledger writers use this extended ISO family. Python also accepts week dates, basic dates
// and several other time and offset forms, so a date-shaped value outside the subset defers.
const ledgerDate = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[T ]([0-9]{2}):[0-9]{2}:[0-9]{2}(?:[.,][0-9]+)?(?:[Zz]|[+-][0-9]{2}:[0-9]{2})?)?\Z`,
);
const dateStart = pythonRegex(String.raw`^[0-9]{4}`);

function recordedAt(value: PyJson | undefined): number | undefined {
  if (typeof value !== "string") return undefined;
  const text = strip(value);
  if (!dateStart.test(text) || text.startsWith("0000")) return undefined;
  const form = ledgerDate.exec(text);
  if (form === null) return deferNow("ledger timestamp needs Python");
  if (Number(form[1]) >= 24) return undefined;
  const time = parseInstant(text.endsWith("z") ? text.slice(0, -1) + "Z" : text);
  if (time === undefined) return undefined;
  if (!Number.isSafeInteger(time.micros))
    return deferNow("ledger timestamp needs Python precision");
  return Math.trunc((time.micros / 1_000_000) * 1000);
}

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
  const raw = row.get("paths");
  return Array.isArray(raw) && raw.length > 0 ? raw : undefined;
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

class LedgerAccess extends Error {}
function fail(kind: ReadFailure): never {
  if (kind === "access") throw new LedgerAccess();
  return deferNow("active brief ledger needs Python");
}

/** The bridge reads the active JSONL only. Scope rows before using either their paths or findings. */
export function recentPathAntibodies(ledger: BriefLedger): PathAntibody[] {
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
    const active = openSegment(ledger.file, fail);
    if (active === undefined) return [];
    try {
      for (const line of linesOf(active.fd, ledger.file, { events, fail }, { pos: 0 })) {
        const row = parseRow(line.text);
        if (row === undefined || aliasRepo(row.get("repo"), ledger.aliases) !== repo) continue;
        const event = row.get("event");
        const key = ledgerRefKey(row.get("ref"));
        const paths = pathsOf(row);
        if (event === "review-round") {
          const source = paths ?? (key === null ? undefined : selected.get(key)?.paths);
          if (source !== undefined) project(row, source, append);
        } else if ((event === "select" || event === "select-receipt") && key !== null && paths) {
          retain(line.text.length + key.length - (selected.get(key)?.size ?? 0));
          selected.set(key, { paths, size: line.text.length + key.length });
        }
      }
    } finally {
      closeSync(active.fd);
    }
  } catch (error) {
    if (error instanceof LedgerAccess) return [];
    throw error;
  }
  const first = added < limit ? 0 : added % limit;
  return [...items.slice(first), ...items.slice(0, first)];
}
