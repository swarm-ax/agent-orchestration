import { compare, type Hlc } from "../shards/hlc.ts";

export type AllowanceReport = {
  readonly host: string;
  readonly stamp: Hlc;
  readonly used: number;
  readonly weight: number;
  readonly claims: number;
  readonly demand: number;
  readonly established: boolean;
  readonly released: boolean;
  readonly seen: ReadonlyMap<string, Hlc>;
  readonly silentInPreviousWindow?: readonly string[];
};

export type ReportHistory = ReadonlyMap<string, readonly AllowanceReport[]>;

export function reportHistory(reports: readonly AllowanceReport[]): ReportHistory {
  const history = new Map<string, AllowanceReport[]>();
  for (const report of reports.toSorted((a, b) => compare(a.stamp, b.stamp))) {
    const entries = history.get(report.host);
    const last = entries?.at(-1);
    if (entries === undefined) history.set(report.host, [report]);
    else if (last === undefined || compare(last.stamp, report.stamp) < 0) entries.push(report);
  }
  return history;
}

export function latestReport(history: ReportHistory, host: string): AllowanceReport | undefined {
  return history.get(host)?.at(-1);
}

export function acknowledgedReport(
  own: readonly AllowanceReport[],
  ack: Hlc | undefined,
  joinedAt?: Hlc,
): AllowanceReport | undefined {
  if (ack === undefined || (joinedAt !== undefined && compare(ack, joinedAt) <= 0))
    return undefined;
  return own.find((report) => compare(report.stamp, ack) === 0);
}

export function members(
  self: string,
  frozen: ReadonlySet<string>,
  history: ReportHistory,
  removed: ReadonlySet<string>,
): string[] {
  const hosts = new Set([self, ...frozen, ...history.keys()]);
  for (const host of hosts) {
    for (const peer of latestReport(history, host)?.seen.keys() ?? []) hosts.add(peer);
  }
  return [...hosts].filter((host) => !removed.has(host)).sort();
}
