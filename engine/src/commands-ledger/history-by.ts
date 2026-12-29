import { join } from "node:path";

import { historyAssets } from "../commands/ledger/history-assets.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import { entryRole, ledgerRefKey, parsePme } from "../commands/review/ledger-fields.ts";
import { openCatalog } from "../host/catalog.ts";
import { parseEntryLine, retention, type Row } from "../host/ledger.ts";
import { roundHalfEven } from "../outcomes/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { norm, resolver, type Resolve } from "../reviewer-selection/entry.ts";
import { deferNow, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const EVENTS = ["select", "complete", "escalate", "usage"];
const RUN_ID = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}\Z`);
const PROVIDER_ID = pythonRegex(String.raw`^[a-zA-Z0-9][a-zA-Z0-9._-]*\Z`);
const STANDARD_TIERS = new Set(["default", "standard", "auto"]);
const CAP = 10;

type Group = {
  key: string;
  model: string;
  display: string;
  refs: Set<string>;
  escalations: number;
  done: number;
  rework: number;
  findings: number;
  bigFindings: bigint;
  useBigFindings: boolean;
  counted: number;
};

function floatNumber(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null || !("\0float" in value)) return undefined;
  const raw = value["\0float"];
  return typeof raw === "number" ? raw : undefined;
}

function isPrintableAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

function checkFloat(n: number): void {
  if (!Number.isFinite(n) || (n !== 0 && Math.abs(n) < 1e-4) || Math.abs(n) >= 1e16) {
    deferNow("grouping needs Python");
  }
}

function formatFloat(n: number): string {
  checkFloat(n);
  return Number.isInteger(n) ? `${n}.0` : String(n);
}

function pyNumber(value: number): string {
  if (Number.isInteger(value)) {
    if (!Number.isSafeInteger(value)) deferNow("grouping needs Python");
    return String(value);
  }
  checkFloat(value);
  return String(value);
}

function pyRepr(value: unknown, inCost = false): string {
  if (value === undefined || value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "string") {
    if (!isPrintableAscii(value)) deferNow("grouping needs Python");
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
    const escaped = value
      .replaceAll("\\", "\\\\")
      .replaceAll(quote, `\\${quote}`)
      .replaceAll("\n", "\\n")
      .replaceAll("\r", "\\r")
      .replaceAll("\t", "\\t");
    return `${quote}${escaped}${quote}`;
  }
  const f = floatNumber(value);
  if (f !== undefined) {
    if (Object.is(f, -0)) deferNow("grouping needs Python");
    return formatFloat(f);
  }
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
  if (f !== undefined) return f === 0 ? "?" : formatFloat(f);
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
      findings: 0,
      bigFindings: 0n,
      useBigFindings: false,
      counted: 0,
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
function findingsAverage(group: Group): string {
  if (group.counted === 0) return "n/a";
  if (group.useBigFindings) return bigAverage(group.bigFindings, group.counted);
  const mean = group.findings / group.counted;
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
    checkFloat(rawCost);
    return String(rawCost);
  }
  deferNow("grouping needs Python");
}

function render(group: Group, lookup: Resolve): string {
  const cost = pyCost(lookup(group.model, true, true)[0]?.get("cost"));
  const rework = group.done === 0 ? "n/a" : `${roundHalfEven((100 * group.rework) / group.done)}%`;
  return (
    `${group.display}: ${group.refs.size} item(s); rework ${rework}; ` +
    `findings avg ${findingsAverage(group)}; escalations ${group.escalations}; cost ${cost}`
  );
}

type Attempt = { group: Group; finish?: Row };

function countFinish({ group, finish }: Attempt): void {
  if (finish?.outcome === "ok" || finish?.outcome === "rework") {
    group.done++;
    if (finish.outcome === "rework") group.rework++;
  }
  const value = finish?.findings;
  if (typeof value === "number" && Number.isInteger(value)) {
    if (group.useBigFindings) {
      group.bigFindings += BigInt(value);
    } else {
      const next = group.findings + value;
      if (Number.isSafeInteger(value) && Number.isSafeInteger(next)) {
        group.findings = next;
      } else {
        group.useBigFindings = true;
        group.bigFindings = BigInt(group.findings) + BigInt(value);
      }
    }
    group.counted++;
  }
}

function needsTierActionCheck(row: Row): boolean {
  const thread = row.tier_thread;
  const tier = row.service_tier;
  if (typeof thread !== "string" || !RUN_ID.test(thread)) return false;
  if (typeof tier !== "string" || tier.trim() === "") return false;
  if (STANDARD_TIERS.has(tier.trim().toLowerCase())) return false;
  const provider = row.provider;
  const hasProvider = typeof provider === "string" && PROVIDER_ID.test(provider);
  return hasProvider || row.source === "codex" || row.source === "claude";
}

function escalatedFrom(row: Record<string, unknown>, raw: string): string {
  if (raw !== "" && !isAscii(raw)) deferNow("grouping needs Python");
  return raw === "" ? rowRung(row) : raw;
}

function grouping(ledger: string, lookup: Resolve, checkTiers: () => void): Group[] {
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
    if (
      row.event === "usage" &&
      entryRole(row) === "implementer" &&
      Object.hasOwn(row, "service_tier")
    ) {
      if (!checkedTiers) {
        checkTiers();
        checkedTiers = true;
      }
      if (needsTierActionCheck(row)) deferNow("grouping needs Python");
    }
    if (entryRole(row) !== "implementer") continue;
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
      const group = groupOf(groups, rowRung(row), lookup);
      group.refs.add(ref);
      attempt = { group };
      attempts.push(attempt);
      open.set(ref, attempt);
    }
    if (row.event === "complete") attempt.finish = row;
  }
  for (const attempt of attempts) countFinish(attempt);
  return Array.from(groups.values()).sort(
    (a, b) => b.refs.size - a.refs.size || (a.key < b.key ? -1 : Number(a.key > b.key)),
  );
}

export function historyBy(input: LedgerEnv, full: boolean): LedgerCommandResult {
  const { cwd, assetsPath } = input;
  const env = input.env ?? {};
  const source = historyAssets(cwd, assetsPath, env, undefined, true, true);
  const lookup = resolver(openCatalog({ cwd, assetsPath, env }));
  const groups = grouping(join(source.folder, "ledger.jsonl"), lookup, () => source.checkTiers());
  const lines = groups.map((group) => render(group, lookup));
  if (!full && lines.length > CAP) {
    lines.length = CAP;
    lines.push(`… ${groups.length - CAP} more (rerun with --full)`);
  }
  return handled(0, [...lines, `ok: ${groups.length} combination(s) for role implementer`]);
}
