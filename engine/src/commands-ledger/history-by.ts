import { join } from "node:path";

import { historyAssets } from "../commands/ledger/history-assets.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import { entryRole, ledgerRefKey, parsePme } from "../commands/review/ledger-fields.ts";
import { openCatalog } from "../host/catalog.ts";
import { parseEntryLine, retention, type Row } from "../host/ledger.ts";
import { roundHalfEven } from "../outcomes/entry.ts";
import { norm, resolver, type Resolve } from "../reviewer-selection/entry.ts";
import {
  compareCodePoints,
  needsTierActionCheck,
  floatRepr,
  stringRepr,
} from "./history-shared.ts";
import { deferNow, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const EVENTS = ["select", "complete", "escalate", "usage"];
const CAP = 10;

type Group = {
  key: string;
  model: string;
  display: string;
  refs: Set<string>;
  escalations: number;
  done: number;
  rework: number;
  findings: Tally;
  unflagged: Tally;
};

/** Integer observations of one group, exact past 2**53. */
type Tally = { total: bigint; counted: number };

function floatNumber(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null || !("\0float" in value)) return undefined;
  const raw = value["\0float"];
  return typeof raw === "number" ? raw : undefined;
}

function pyNumber(value: number): string {
  if (Number.isInteger(value)) {
    if (!Number.isSafeInteger(value)) deferNow("grouping needs Python");
    return String(value);
  }
  return floatRepr(value);
}

function pyRepr(value: unknown, inCost = false): string {
  if (value === undefined || value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "string") return stringRepr(value);
  const f = floatNumber(value);
  if (f !== undefined) return floatRepr(f);
  if (typeof value === "number") {
    if (Object.is(value, -0) || (inCost && Number.isInteger(value)))
      deferNow("grouping needs Python");
    return pyNumber(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => pyRepr(item, inCost)).join(", ")}]`;
  deferNow("grouping needs Python");
}

function pyPart(value: unknown): string {
  if (value === undefined || value === null || value === "" || value === false || value === 0)
    return "?";
  if (value === true) return "True";
  if (typeof value === "string") return value;
  const f = floatNumber(value);
  if (f !== undefined) return f === 0 ? "?" : floatRepr(f);
  if (typeof value === "number") return pyNumber(value);
  if (Array.isArray(value))
    return value.length === 0 ? "?" : `[${value.map((item) => pyRepr(item)).join(", ")}]`;
  deferNow("grouping needs Python");
}

function rowRung(row: Row): string {
  return `${pyPart(row.provider)}:${pyPart(row.model)}@${pyPart(row.effort)}`;
}

function fallbackGroup(raw: string, lookup: Resolve): [string, string, string] {
  const trimmed = raw.trim();
  const at = trimmed.lastIndexOf("@");
  const pair = at >= 0 ? trimmed.slice(0, at) : raw;
  const rawEff = at >= 0 ? trimmed.slice(at + 1) : "";
  const colon = pair.indexOf(":");
  const rawProv = colon >= 0 ? pair.slice(0, colon) : pair;
  const rawMid = colon >= 0 ? pair.slice(colon + 1) : "";
  const prov = rawProv.trim() || "?";
  const mid = rawMid.trim() || "?";
  const eff = rawEff.trim().toLowerCase() || "?";
  let canonMid = "?";
  if (mid !== "?") {
    const [matched, ambiguous] = lookup(mid, false, true);
    const id = !ambiguous ? matched?.get("id") : undefined;
    canonMid = norm(typeof id === "string" ? id : mid);
  }
  const key = `${prov === "?" ? "?" : norm(prov)}:${canonMid}@${eff}`;
  return [key, `${prov}:${canonMid}@${eff}`, canonMid];
}

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) >= 128) return false;
  return true;
}

/** Port of Python's `_canon_pme(raw, catalog, key=True/False)` returning `[key, display, keyMid]`. */
function canonPme(raw: string, lookup: Resolve): [string, string, string] | undefined {
  const rung = isAscii(raw) ? parsePme(raw) : undefined;
  if (rung === undefined) return undefined;
  const [provider, rawModel, effort] = rung;
  const [exact] = lookup(rawModel, false, true);
  let keyMid: string;
  let dispMid: string;
  if (exact !== undefined) {
    const id = exact.get("id");
    if (typeof id !== "string") return undefined;
    const aliases = exact.get("aliases");
    const lowered = rawModel.toLowerCase();
    const declaredAlias =
      Array.isArray(aliases) &&
      aliases.some((alias) => typeof alias === "string" && lowered === alias.toLowerCase());
    keyMid = norm(id);
    if ((rawModel.includes("/") || rawModel.includes(":")) && declaredAlias) {
      if (!isAscii(id)) deferNow("grouping needs Python");
      dispMid = lowered !== id.toLowerCase() ? rawModel : id;
    } else {
      dispMid = id;
    }
  } else if (lookup(rawModel, true, true)[0] !== undefined) {
    keyMid = rawModel;
    dispMid = rawModel;
  } else {
    keyMid = norm(rawModel);
    dispMid = rawModel.includes("/") || rawModel.includes(":") ? rawModel : norm(rawModel);
  }
  return [`${norm(provider)}:${keyMid}@${effort}`, `${provider}:${dispMid}@${effort}`, keyMid];
}

function groupOf(groups: Map<string, Group>, raw: string, lookup: Resolve): Group {
  const [key, display, model] = canonPme(raw, lookup) ?? fallbackGroup(raw, lookup);
  let group = groups.get(key);
  if (group === undefined) {
    group = {
      key,
      model,
      display,
      refs: new Set(),
      escalations: 0,
      done: 0,
      rework: 0,
      findings: { total: 0n, counted: 0 },
      unflagged: { total: 0n, counted: 0 },
    };
    groups.set(key, group);
  }
  group.display = display;
  return group;
}

/** Ties-to-even decimal formatting for a BigInt numerator over a positive integer denominator. */
function bigAverage(total: bigint, count: number): string {
  const neg = total < 0n;
  const abs = neg ? -total : total;
  const denom = BigInt(count);
  const scaled = abs * 10n;
  let q = scaled / denom;
  const r = scaled % denom;
  const twiceR = r * 2n;
  if (twiceR > denom || (twiceR === denom && (q & 1n) === 1n)) q += 1n;
  const intPart = q / 10n;
  const fracPart = q % 10n;
  return `${neg ? "-" : ""}${intPart}.${fracPart}`;
}

// CPython formats the binary quotient with ties to even. Exact half-tenths have odd quarters.
function average({ total, counted }: Tally): string {
  if (counted === 0) return "n/a";
  if (total > BigInt(Number.MAX_SAFE_INTEGER) || total < -BigInt(Number.MAX_SAFE_INTEGER))
    return bigAverage(total, counted);
  const mean = Number(total) / counted;
  const size = Math.abs(mean);
  const nearest = size.toFixed(1);
  const digit = Number(nearest.at(-1));
  const fixed =
    (size * 4) % 2 === 1 && digit % 2 === 1 ? nearest.slice(0, -1) + String(digit - 1) : nearest;
  return (mean < 0 ? "-" : "") + fixed;
}

function pyCost(rawCost: unknown): string {
  if (
    rawCost === undefined ||
    rawCost === null ||
    rawCost === "" ||
    rawCost === false ||
    rawCost === 0
  )
    return "?";
  if (rawCost === true) return "True";
  if (typeof rawCost === "string") return rawCost;
  if (Array.isArray(rawCost))
    return rawCost.length === 0 ? "?" : `[${rawCost.map((item) => pyRepr(item, true)).join(", ")}]`;
  if (typeof rawCost === "number" && !Number.isInteger(rawCost)) {
    return pyPart(rawCost);
  }
  deferNow("grouping needs Python");
}

function render(group: Group, lookup: Resolve, role: string): string {
  const cost = pyCost(lookup(group.model, true, true)[0]?.get("cost"));
  const rework = group.done === 0 ? "n/a" : `${roundHalfEven((100 * group.rework) / group.done)}%`;
  const unflagged = role === "orchestrator" ? `; unflagged avg ${average(group.unflagged)}` : "";
  return (
    `${group.display}: ${group.refs.size} item(s); rework ${rework}; ` +
    `findings avg ${average(group.findings)}${unflagged}; ` +
    `escalations ${group.escalations}; cost ${cost}`
  );
}

type Attempt = { group: Group; finish?: Row };

function countFinish({ group, finish }: Attempt): void {
  if (finish?.outcome === "ok" || finish?.outcome === "rework") {
    group.done++;
    if (finish.outcome === "rework") group.rework++;
  }
  observe(group.findings, finish?.findings);
  observe(group.unflagged, finish?.unflagged);
}

function observe(tally: Tally, value: unknown): void {
  if (typeof value !== "number" || !Number.isInteger(value)) return;
  tally.total += BigInt(value);
  tally.counted++;
}

function escalatedFrom(row: Record<string, unknown>, raw: string): string {
  if (raw !== "" && !isAscii(raw)) deferNow("grouping needs Python");
  return raw === "" ? rowRung(row) : raw;
}

/** The spelling one attempt ran as: an orchestrator's own `effective` rung, else its fields. */
function attemptRung(row: Row, role: string): string {
  const effective = row.effective;
  if (role !== "orchestrator" || typeof effective !== "string") return rowRung(row);
  if (!isAscii(effective)) deferNow("grouping needs Python");
  // `_parse_pme` without slashes: the provider is separated by a colon.
  const colon = effective.slice(0, Math.max(effective.lastIndexOf("@"), 0)).includes(":");
  return colon && parsePme(effective, true) !== undefined ? effective : rowRung(row);
}

function grouping(ledger: string, lookup: Resolve, role: string, checkTiers: () => void): Group[] {
  const retain = retention();
  const groups = new Map<string, Group>();
  const open = new Map<string, Attempt>();
  const attempts: Attempt[] = [];
  let checkedTiers = false;
  for (const { text: line } of ledgerLines(ledger, { stable: true })) {
    const row = parseEntryLine(line, "skipMalformed", (event) =>
      EVENTS.some((kind) => kind === event),
    );
    if (row === undefined) continue;
    if (row.event === "usage" && entryRole(row) === role && Object.hasOwn(row, "service_tier")) {
      if (!checkedTiers) {
        checkTiers();
        checkedTiers = true;
      }
      if (needsTierActionCheck(row)) deferNow("grouping needs Python");
    }
    if (entryRole(row) !== role) continue;
    const ref = ledgerRefKey(row.ref);
    if (ref === null) continue;
    if (row.event === "escalate" && typeof row.from === "string") {
      retain(line.length);
      groupOf(groups, escalatedFrom(row, row.from), lookup).escalations++;
    }
    if (row.event !== "select" && row.event !== "complete") continue;
    retain(line.length);
    let attempt = open.get(ref);
    if (row.event === "select" || attempt === undefined) {
      const group = groupOf(groups, attemptRung(row, role), lookup);
      group.refs.add(ref);
      attempt = { group };
      attempts.push(attempt);
      open.set(ref, attempt);
    }
    if (row.event === "complete") attempt.finish = row;
  }
  for (const attempt of attempts) countFinish(attempt);
  return Array.from(groups.values()).sort(
    (a, b) => b.refs.size - a.refs.size || compareCodePoints(a.key, b.key),
  );
}

export type ByRequest = {
  by: string;
  role: string;
  full: boolean;
  /** `--ref` and `--last`, which this view ignores and names. */
  ignored: readonly string[];
};

export function historyBy(input: LedgerEnv, request: ByRequest): LedgerCommandResult {
  const { cwd, assetsPath } = input;
  const { by, role, full, ignored } = request;
  const env = input.env ?? {};
  const source = historyAssets(cwd, assetsPath, env, undefined, true, true);
  if (by !== "model,effort" || role === "")
    return handled(1, [
      role === "" ? "error: --by needs --role" : "error: --by takes model,effort and needs --role",
      "error: 1 problem(s); action: rerun history with --role implementer|reviewer|orchestrator --by model,effort",
    ]);
  const note = ignored.length === 0 ? [] : [`note: ignored with --by: ${ignored.join(", ")}`];
  const lookup = resolver(openCatalog({ cwd, assetsPath, env }));
  const groups = grouping(join(source.folder, "ledger.jsonl"), lookup, role, () =>
    source.checkTiers(),
  );
  const lines = groups.map((group) => render(group, lookup, role));
  if (!full && lines.length > CAP) {
    lines.length = CAP;
    lines.push(`… ${groups.length - CAP} more (rerun with --full)`);
  }
  return handled(0, [...note, ...lines, `ok: ${groups.length} combination(s) for role ${role}`]);
}
