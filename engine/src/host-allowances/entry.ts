import { compare, type Hlc } from "../shards/hlc.ts";
import { canEstablish } from "./membership.ts";
import {
  acknowledgedReport,
  latestReport,
  members,
  reportHistory,
  type AllowanceReport,
  type ReportHistory,
} from "./reports.ts";
import { waterFill } from "./water-fill.ts";

export { canRelease, evictedAtBoundary, membershipAtBoundary } from "./membership.ts";
export { reportHistory, type AllowanceReport } from "./reports.ts";

export type AllowanceOptions = {
  readonly reserveFloor?: number;
  readonly maxHosts?: number;
  readonly floors?: ReadonlyMap<string, number>;
  readonly caps?: ReadonlyMap<string, number>;
};

type AllowanceView = {
  readonly self: string;
  readonly joinedAt: Hlc;
  readonly pulled: boolean;
  readonly established: boolean;
  readonly multiHost: boolean;
  readonly frozen: ReadonlySet<string>;
  readonly retired?: ReadonlySet<string>;
  readonly evicted?: ReadonlySet<string>;
  readonly reports: readonly AllowanceReport[];
  readonly used: number;
  readonly unestablishedUsed: number;
  readonly ceiling: number;
  readonly externalSpend?: number;
  readonly syncLagSampleCount?: number;
  readonly burnDuringSyncLag?: number;
  readonly options?: AllowanceOptions;
};

function fraction(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function maxHosts(view: AllowanceView): number {
  const count = view.options?.maxHosts ?? 20;
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new RangeError(
      "Invalid maxHosts; action: set preferences.fleet.max_hosts to a positive integer",
    );
  }
  return count;
}

function cap(view: AllowanceView, host: string): number {
  const value = view.options?.caps?.get(host) ?? 1;
  if (!fraction(value)) {
    throw new RangeError(
      "Invalid host cap; action: set host_allowances.caps entries between 0 and 1",
    );
  }
  return value;
}

function reserve(view: AllowanceView): number {
  const floor = view.options?.reserveFloor ?? (view.multiHost ? 0.15 : 0);
  if (!fraction(floor)) {
    throw new RangeError(
      "Invalid reserve floor; action: set host_allowances.reserve_floor between 0 and 1",
    );
  }
  const measured = (view.syncLagSampleCount ?? 0) < 20 ? 0 : (view.burnDuringSyncLag ?? 0);
  return Math.min(view.ceiling, Math.max(floor * view.ceiling, measured));
}

function weightedDemand(report: AllowanceReport, options: AllowanceOptions | undefined): number {
  return (
    report.weight * Math.max(options?.floors?.get(report.host) ?? 0, report.claims + report.demand)
  );
}

function peerAck(
  own: readonly AllowanceReport[],
  peer: AllowanceReport,
  view: AllowanceView,
): AllowanceReport | undefined {
  return (
    acknowledgedReport(own, peer.seen.get(view.self), view.joinedAt) ??
    (!peer.established ? own.find((report) => report.seen.has(peer.host)) : undefined)
  );
}

function ackFloor(
  own: readonly AllowanceReport[],
  peers: readonly AllowanceReport[],
  view: AllowanceView,
): AllowanceReport | undefined {
  let floor = own.at(-1);
  for (const peer of peers) {
    const ack = peerAck(own, peer, view);
    if (ack === undefined) {
      if (peer.established) return undefined;
    } else if (floor === undefined || compare(ack.stamp, floor.stamp) < 0) {
      floor = ack;
    }
  }
  return floor;
}

function fill(
  view: AllowanceView,
  history: ReportHistory,
  reports: readonly AllowanceReport[],
  floor: AllowanceReport,
  reserveUnits: number,
): number {
  const envelope = view.ceiling - reserveUnits;
  const demand = (report: AllowanceReport) => weightedDemand(report, view.options);
  const ownDemand = (history.get(view.self) ?? []).reduce(
    (minimum, report) =>
      compare(report.stamp, floor.stamp) < 0 ? minimum : Math.min(minimum, demand(report)),
    Infinity,
  );
  const sunk = reports.reduce(
    (sum, report) => sum + (report.host === view.self ? floor.used : report.used),
    0,
  );
  const available = Math.max(0, envelope - sunk - (view.externalSpend ?? 0));
  const recipients = reports.filter(
    (report) => !report.released && view.retired?.has(report.host) !== true,
  );
  const shares = recipients.map((report) => ({
    weight: report.host === view.self ? ownDemand : demand(report),
    limit: Math.max(
      0,
      cap(view, report.host) * envelope - (report.host === view.self ? floor.used : report.used),
    ),
  }));
  const local =
    waterFill(available, shares)[recipients.findIndex((report) => report.host === view.self)] ?? 0;
  return Math.max(0, floor.used + local - view.used);
}

export function allocateAllowance(view: AllowanceView): {
  readonly remaining: number;
  readonly reserve: number;
  readonly established: boolean;
} {
  const history = reportHistory(view.reports);
  const own = history.get(view.self) ?? [];
  const buffer = reserve(view);
  const result = (remaining: number, established: boolean) => ({
    remaining,
    reserve: buffer,
    established,
  });
  if (own.at(-1)?.released === true || view.retired?.has(view.self) === true)
    return result(0, false);
  if (!view.multiHost)
    return result(Math.max(0, view.ceiling - buffer - (view.externalSpend ?? 0) - view.used), true);

  const frozen = new Set([...view.frozen].filter((host) => view.evicted?.has(host) !== true));
  const hosts = members(view.self, frozen, history, view.retired ?? new Set());
  const peers = hosts
    .filter((host) => host !== view.self)
    .map((host) => latestReport(history, host));
  const established = view.established || (view.pulled && canEstablish(own, peers, view.joinedAt));
  if (!established) {
    return result(Math.max(0, buffer / (2 * maxHosts(view)) - view.unestablishedUsed), false);
  }
  if (!view.pulled || peers.some((peer) => peer === undefined)) return result(0, true);

  const active = peers.filter((peer) => peer !== undefined).filter((peer) => !peer.released);
  const floor = ackFloor(own, active, view);
  const reports = [...new Set([...hosts, ...(view.retired ?? [])])]
    .sort()
    .map((host) => latestReport(history, host))
    .filter((report) => report !== undefined);
  return result(floor === undefined ? 0 : fill(view, history, reports, floor, buffer), true);
}
