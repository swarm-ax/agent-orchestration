import { join } from "node:path";

import { historyAssets } from "../commands/ledger/history-assets.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import { entryRole, ledgerRefKey } from "../commands/review/ledger-fields.ts";
import { parseEntryLine, retention, type Row } from "../host/ledger.ts";
import { printable } from "../host/text.ts";
import { roundHalfEven } from "../outcomes/entry.ts";
import {
  groupCost,
  groupRung,
  openGroups,
  rowRung,
  type CatalogGroups,
} from "./history-by-rung.ts";
import { compareCodePoints, needsTierActionCheck } from "./history-shared.ts";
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
  findings: number;
  bigFindings: bigint;
  useBigFindings: boolean;
  counted: number;
};

function groupOf(groups: Map<string, Group>, raw: string, catalog: CatalogGroups): Group {
  const [key, display, model] = groupRung(raw, catalog);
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

function render(group: Group, catalog: CatalogGroups): string {
  const cost = groupCost(group.model, catalog);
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

function grouping(ledger: string, catalog: CatalogGroups, checkTiers: () => void): Group[] {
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
      groupOf(groups, row.from || rowRung(row, line), catalog).escalations++;
    }
    if (row.event !== "select" && row.event !== "complete") continue;
    retain(line.length);
    let attempt = open.get(ref);
    if (row.event === "select" || attempt === undefined) {
      const group = groupOf(groups, rowRung(row, line), catalog);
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

export function historyBy(input: LedgerEnv, full: boolean): LedgerCommandResult {
  const { cwd, assetsPath } = input;
  const env = input.env ?? {};
  const source = historyAssets(cwd, assetsPath, env, undefined, true, true);
  const catalog = openGroups(cwd, assetsPath, env);
  const groups = grouping(join(source.folder, "ledger.jsonl"), catalog, () => source.checkTiers());
  const lines = groups.map((group) => render(group, catalog));
  if (!full && lines.length > CAP) {
    lines.length = CAP;
    lines.push(`… ${groups.length - CAP} more (rerun with --full)`);
  }
  printable(lines.join("\n"), env);
  return handled(0, [...lines, `ok: ${groups.length} combination(s) for role implementer`]);
}
