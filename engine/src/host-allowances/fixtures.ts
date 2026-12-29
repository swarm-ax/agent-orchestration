import type { Hlc } from "../shards/hlc.ts";
import { allocateAllowance, type AllowanceReport } from "./entry.ts";

export const stamp = (host: string, wall: number): Hlc => ({ wall, node: host, counter: 0 });

export function report(
  host: string,
  tick: number,
  fields: Partial<Omit<AllowanceReport, "host" | "stamp">> = {},
): AllowanceReport {
  return {
    host,
    stamp: stamp(host, tick),
    used: 0,
    weight: 1,
    claims: 0,
    demand: 50,
    established: true,
    released: false,
    seen: new Map(),
    ...fields,
  };
}

export const seen = (...reports: AllowanceReport[]): ReadonlyMap<string, Hlc> =>
  new Map(reports.map((item) => [item.host, item.stamp]));

export function allowance(
  self: string,
  reports: readonly AllowanceReport[],
  fields: Partial<Parameters<typeof allocateAllowance>[0]> = {},
): ReturnType<typeof allocateAllowance> {
  return allocateAllowance({
    self,
    reports,
    ceiling: 1000,
    used: 0,
    unestablishedUsed: 0,
    multiHost: true,
    established: true,
    pulled: true,
    joinedAt: stamp(self, 0),
    frozen: new Set(),
    ...fields,
  });
}
