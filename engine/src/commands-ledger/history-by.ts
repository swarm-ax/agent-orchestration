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
const PLAIN_NAME = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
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

function pyPart(value: unknown): string {
  if (value === undefined || value === null || value === "" || value === false || value === 0)
    return "?";
  if (value === true) return "True";
  return typeof value === "string" || typeof value === "number" ? String(value) : "?";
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

function groupOf(groups: Map<string, Group>, raw: string, lookup: Resolve): Group {
  const rung = isAscii(raw) ? parsePme(raw) : undefined;
  let key: string;
  let display: string;
  let model: string;
  if (rung !== undefined && PLAIN_NAME.test(rung[0]) && PLAIN_NAME.test(rung[1])) {
    const [provider, rawModel, effort] = rung;
    const [matched, ambiguous] = lookup(rawModel, false, true);
    const id = matched?.get("id") ?? norm(rawModel);
    if (!ambiguous && typeof id === "string" && PLAIN_NAME.test(id)) {
      model = norm(id);
      key = `${norm(provider)}:${model}@${effort}`;
      display = `${provider}:${id}@${effort}`;
    } else {
      [key, display, model] = fallbackGroup(raw, lookup);
    }
  } else {
    [key, display, model] = fallbackGroup(raw, lookup);
  }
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

function render(group: Group, lookup: Resolve): string {
  const rawCost = lookup(group.model, true, true)[0]?.get("cost");
  const cost =
    rawCost === undefined ||
    rawCost === null ||
    rawCost === "" ||
    rawCost === false ||
    rawCost === 0
      ? "?"
      : rawCost === true
        ? "True"
        : typeof rawCost === "string" || typeof rawCost === "number"
          ? String(rawCost)
          : "?";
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

function grouping(ledger: string, lookup: Resolve): Group[] {
  const retain = retention();
  const groups = new Map<string, Group>();
  const open = new Map<string, Attempt>();
  const attempts: Attempt[] = [];
  for (const { text: line } of ledgerLines(ledger, { stable: true })) {
    const row = parseEntryLine(line, "skipMalformed", (event) =>
      EVENTS.some((kind) => kind === event),
    );
    if (row === undefined) continue;
    if (row.event === "usage" && row.role === "implementer" && needsTierActionCheck(row))
      deferNow("grouping needs Python");
    if (entryRole(row) !== "implementer") continue;
    const ref = ledgerRefKey(row.ref);
    if (ref === null) continue;
    if (row.event === "escalate" && typeof row.from === "string") {
      retain(line.length);
      groupOf(groups, row.from, lookup).escalations++;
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
  const { folder } = historyAssets(cwd, assetsPath, env, undefined, true, true);
  const lookup = resolver(openCatalog({ cwd, assetsPath, env }));
  const groups = grouping(join(folder, "ledger.jsonl"), lookup);
  const lines = groups.map((group) => render(group, lookup));
  if (!full && lines.length > CAP) {
    lines.length = CAP;
    lines.push(`… ${groups.length - CAP} more (rerun with --full)`);
  }
  return handled(0, [...lines, `ok: ${groups.length} combination(s) for role implementer`]);
}
