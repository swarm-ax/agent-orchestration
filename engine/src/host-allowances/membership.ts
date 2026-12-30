import type { Hlc } from "../shards/hlc.ts";
import {
  acknowledgedReport,
  latestReport,
  type AllowanceReport,
  type ReportHistory,
} from "./reports.ts";

export function canEstablish(
  own: readonly AllowanceReport[],
  peers: readonly (AllowanceReport | undefined)[],
  joinedAt: Hlc,
): boolean {
  const active = peers.filter((peer) => peer?.released !== true);
  const host = own.at(-1)?.host;
  if (host === undefined || !active.some((peer) => peer?.established === true)) return false;
  return active.every((peer) => acknowledgedReport(own, peer?.seen.get(host), joinedAt));
}

export function canRelease(
  established: boolean,
  peers: readonly (AllowanceReport | undefined)[],
): boolean {
  return !established || peers.some((peer) => peer?.established === true && !peer.released);
}

function acknowledgedBy(
  host: string,
  established: ReadonlySet<string>,
  previous: ReportHistory,
): number {
  const own = previous.get(host) ?? [];
  return [...established].filter((voter) =>
    voter === host
      ? own.length > 0
      : acknowledgedReport(own, latestReport(previous, voter)?.seen.get(host)) !== undefined,
  ).length;
}

function silentAtBoundary(established: ReadonlySet<string>, previous: ReportHistory): string[] {
  if (established.size <= 2) return [];
  return [...established]
    .filter((host) => acknowledgedBy(host, established, previous) <= established.size / 2)
    .sort();
}

export function membershipAtBoundary(
  self: string,
  established: ReadonlySet<string>,
  previous: ReportHistory,
): { established: boolean; silentInPreviousWindow: readonly string[] } {
  const silent = silentAtBoundary(established, previous);
  const surviving = established.has(self) && !silent.includes(self);
  return { established: surviving, silentInPreviousWindow: surviving ? silent : [] };
}

export function evictedAtBoundary(
  established: ReadonlySet<string>,
  current: ReportHistory,
): Set<string> {
  if (established.size <= 2) return new Set();
  const votes = new Map<string, number>();
  for (const host of established) {
    const first = current.get(host)?.[0];
    if (first?.established !== true || first.released) continue;
    for (const peer of new Set(first.silentInPreviousWindow)) {
      if (established.has(peer) && peer !== host) votes.set(peer, (votes.get(peer) ?? 0) + 1);
    }
  }
  return new Set(
    [...votes].filter(([, count]) => count > established.size / 2).map(([host]) => host),
  );
}
