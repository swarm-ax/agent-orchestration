import { preferenceNumber, type YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import * as models from "../reviewer-selection/entry.ts";
import { exhaustedTier, requireSpentCosts, type ScanOffers } from "./exhausted-tier.ts";
import { before, EFFORTS, POLICIES, type Row, type Scan } from "./rank.ts";
import type { Pacing } from "./reviewer-pacing.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

export type PaceOffer = {
  read: Pacing;
  peer: boolean;
  normal: boolean;
  paced: boolean;
  priorLow: number;
  floatPenalty: boolean;
  count?: () => void;
  status?: string;
};

export function attach(
  scan: Scan,
  offered: Row,
  read: Pacing,
  state: string,
  policy: string,
  paced: boolean,
  floor: number,
  count?: () => void,
): void {
  let row = offered;
  const normal = policy === "normal" || policy === "preserve";
  const lower = normal && read.aware ? row.rated.find(([, score]) => score >= floor) : undefined;
  if (lower && EFFORTS.indexOf(lower[0]) < EFFORTS.indexOf(row.effort)) {
    read.down = { effort: row.effort, key: [...row.key] };
    row.key[8] = EFFORTS.indexOf(lower[0]);
    row.key[11] = lower[1];
    row = { ...row, effort: lower[0] };
  }
  const flat = normal && paced ? read.flat : undefined;
  if (flat && state !== "low") scan.notes.push([row.pair, "over pace: " + flat.detail]);
  const base = Math.max(row.key[2] ?? 0, Number(Boolean(flat)));
  const low = Math.max(base, read.applied ? read.penalty : 0);
  row.key[2] = low;
  if (read.applied) {
    row.key[5] = -read.surplus;
    row.key[6] = Number(!read.surplus);
  }
  const pace: PaceOffer = {
    read,
    normal,
    paced,
    peer: read.valid && !read.aware && state === "ok" && !row.emergency,
    priorLow: low,
    floatPenalty: low > base,
    ...(count ? { count } : {}),
    status: state,
  };
  scan.rows.push({ ...row, pace, surplus: read.applied ? read.surplus : 0 });
}

export function penalize(rows: Row[]): void {
  const peer = rows.some((row) => row.pace?.peer === true);
  for (const row of rows) {
    const pace = row.pace;
    if (pace?.normal !== true) continue;
    const aware = pace.read.aware !== undefined && (pace.paced || peer);
    if (aware) {
      row.key[2] = Math.max(1, pace.priorLow);
      if (pace.priorLow <= 1) pace.floatPenalty = false;
    }
    if (aware || pace.read.down || (pace.paced && pace.read.flat !== undefined)) pace.count?.();
  }
}

export function compareOffers(a: Row, b: Row): number {
  return Number(a.demoted === true) - Number(b.demoted === true) || before(a.key, b.key);
}

// Anchor each band to its highest adjustment, not to the previous member.
export function bands(rows: Row[], assets: YamlMap): void {
  if (!rows.some((row) => row.surplus > 0)) return;
  const margin = preferenceNumber(assets, "select.tie_margin", 0.5);
  let prefix = "",
    anchor = 0,
    band = 0;
  for (const row of rows) {
    const next = [Number(row.demoted === true), ...row.key.slice(0, 5)].join();
    if (prefix !== next || anchor - row.surplus > margin) {
      band = prefix === next ? band + 1 : 1;
      prefix = next;
      anchor = row.surplus;
    }
    row.key[5] = band;
  }
  rows.sort(compareOffers);
}

export function paceAdvice(
  rows: Row[],
  winner: Row | undefined,
  order: (rows: Row[]) => Row | undefined,
): string[] {
  const shift = winner?.pace?.read.down;
  if (winner && shift && winner.pace?.read.aware)
    return [
      `advisory: quota pacing downshifted ${winner.pair} from ${shift.effort} to ${winner.effort} (${winner.pace.read.aware.detail})`,
    ];
  if (
    !winner ||
    rows.length < 2 ||
    !rows.some((row) => row.pace?.normal === true && row.pace.read.aware !== undefined)
  )
    return [];
  const prior = rows.map((row) => {
    const down = row.pace?.read.down;
    const key = [...row.key];
    if (down) key.splice(8, 4, ...down.key.slice(8));
    key[2] = row.pace?.priorLow ?? 0;
    key[5] = -row.surplus;
    key[10] = 0;
    return { ...row, effort: down?.effort ?? row.effort, key };
  });
  const old = order(prior);
  const over = old?.pace?.read.aware;
  if (!old || !over || old.pace?.normal !== true || old.pair === winner.pair) return [];
  return [
    `advisory: quota pacing preferred ${winner.pair}@${winner.effort} over over-pace ${old.pair}@${old.effort} (${over.detail})`,
  ];
}

export function spareAdvisory(scan: Scan, preferred: string[] = []): string[] {
  if (preferred.length > 0) return preferred;
  let best: Row | undefined;
  for (const row of scan.rows) {
    const surplus = row.pace?.read.surplus ?? 0;
    const top = best?.pace?.read.surplus ?? 0;
    if (surplus >= 1.25 && (!best || surplus > top || (surplus === top && row.pair > best.pair)))
      best = row;
  }
  if (!best) return [];
  if (!pythonRegex(String.raw`^[A-Za-z0-9_-]{1,40}\Z`).test(best.provider))
    deferNow("a provider name to quote");
  return [
    `advisory: quota pacing projects spare quota in ${best.provider} near reset. Consider an owner-approved temporary grant before using premium capacity.`,
  ];
}

/** `SHORT_RESET_WAIT`. */
const SHORT_RESET_WAIT = 90 * 60_000;

const reserve = (row: Row): boolean => row.key[4] === POLICIES.indexOf("preserve");

export function pickedPaceNotes(pick: Row, competitors: number): string[] {
  return pick.paceMissing === true && competitors > 1
    ? [`note: pace unavailable: ${pick.pair}`]
    : [];
}

/**
 * `_picked_pace_notes` for a reserve pick. A pick among reserves of one family may instead queue its
 * step for a short reset (`_short_reset_target`); that answer records a follow-up and stays Python's.
 */
export function reserveNotes(
  pick: Row,
  meet: readonly Row[],
  shortReset: {
    offers: ScanOffers;
    host: SelectHost;
    available: readonly string[];
    tier: string;
    floor: number;
  },
  answered = true,
): string[] {
  if (!reserve(pick)) return [];
  if (!answered) deferNow("a reserve pick");
  const family = models.family(pick.model);
  if (meet.every((row) => reserve(row) && models.family(row.model) === family)) {
    const { offers, host, available, tier, floor } = shortReset;
    // The reset scan has no author. It records skipped grants in offer order
    // before filtering on family, eligibility, cost or exhaustion.
    const unauthored = { ...offers, author: undefined };
    const peers = available.filter((pair) => {
      const [model] = host.resolve(pair.slice(pair.indexOf(":") + 1), true, true);
      if (model === undefined) return false;
      for (const note of offers.grants.skipped(model.get("id") as string))
        offers.scan.granted.add(note);
      return models.family(model) === family;
    });
    requireSpentCosts(unauthored, host, available, floor);
    const spent = exhaustedTier(unauthored, host, peers, tier, floor);
    if (spent?.reset !== undefined && spent.reset.ms - host.now.ms <= SHORT_RESET_WAIT)
      deferNow("a short reset may queue this step");
  }
  return pickedPaceNotes(pick, meet.length);
}
