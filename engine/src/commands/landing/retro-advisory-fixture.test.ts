// Shared by the retro-advisory*.process.test.ts files: friction rows that make a retro due, and the
// land-check calls that approve with them (#617 C1-B5a).
import assert from "node:assert/strict";

import { samePython, setup } from "./review-only-fixture.test.ts";

export type Row = Record<string, unknown>;
export type Fixture = ReturnType<typeof setup>;

/** An ISO stamp `hours` before now: `land-check` reads the clock, so no case sits on a limit. */
export const ago = (hours: number): string =>
  `${new Date(Date.now() - hours * 3_600_000).toISOString().slice(0, 19)}+00:00`;
export const friction = (severity: unknown, extra: Row = {}): Row => ({
  event: "friction",
  repo: "demo",
  ref: "item-1",
  note: "n",
  severity,
  ts: ago(1),
  ...extra,
});
export const retro = (phase: string, hours: number, extra: Row = {}): Row => ({
  event: "retro",
  repo: "demo",
  phase,
  claim: "c1",
  ts: ago(hours),
  ...extra,
});
export const filing = (rows: readonly number[], extra: Row = {}): Row => ({
  event: "filing",
  repo: "demo",
  ref: "g1",
  rows,
  ts: ago(2),
  ...extra,
});
export const TWELVE = [
  ...Array.from({ length: 4 }, () => friction("P2")),
  ...Array.from({ length: 8 }, () => friction("P3")),
];
export const THREE = [friction("P3"), friction("P3"), friction("P2")];

/** `preferences.retro` (and the ledger's) as the assets file sets them. */
export const preferences = (retroLines: string, ledgerLines = ""): string =>
  "preferences:\n  review:\n    cross_family_high_risk: false\n" +
  (retroLines === "" ? "" : `  retro:\n    ${retroLines}\n`) +
  (ledgerLines === "" ? "" : `  ledger:\n    ${ledgerLines}\n`);

/** One review-only approval, compared with Python; `shown` is the advisory line both must print. */
export function approves(fx: Fixture, rows: readonly Row[], shown?: string): void {
  const { exitCode, stdout } = samePython(fx, [...rows, fx.clean]);
  assert.equal(exitCode, 0, stdout);
  const lines = stdout.split("\n").filter((line) => line.startsWith("advisory: retro due"));
  if (shown === undefined) assert.deepEqual(lines, []);
  else assert.ok(lines.length === 1 && lines[0]?.includes(shown) === true, `${shown}\n${stdout}`);
}
