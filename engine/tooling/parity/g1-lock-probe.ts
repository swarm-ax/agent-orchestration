// Run from the repository root with node engine/tooling/parity/g1-lock-probe.ts --fixture select
import process from "node:process";
import { parseArgs } from "node:util";

import { measureContention } from "./fixtures/g1-lock-contention.ts";

type Report = {
  ok: boolean;
  holdMs: number;
  lockHoldMs: number;
  retries: number;
  invalidations: number;
  defers: number;
  injections: string[];
  exitCode: number | null;
  failure?: string;
};

export async function runProbe(
  fixture: "select" | "dispatch-check",
  holdMs = 5000,
  maxLockHoldMs = 20,
): Promise<Report> {
  const { holds, invalidations, exitCode, defers, injections, output } = await measureContention(
    fixture,
    holdMs,
  );
  const retries = Math.max(0, holds.length - 1);
  const lockHoldMs = Math.max(0, ...holds);
  const ok =
    exitCode === 0 &&
    holds.length === 1 &&
    defers === 0 &&
    invalidations === 0 &&
    lockHoldMs > 0 &&
    lockHoldMs < maxLockHoldMs;
  return {
    ok,
    holdMs,
    exitCode,
    lockHoldMs,
    invalidations,
    retries,
    defers,
    injections,
    ...(ok ? {} : { failure: output }),
  };
}

if (import.meta.main) {
  const {
    values: { fixture },
  } = parseArgs({ options: { fixture: { type: "string" } } });
  if (fixture !== "select" && fixture !== "dispatch-check")
    throw new Error("use --fixture select or --fixture dispatch-check");
  const report = await runProbe(fixture);
  console.log(JSON.stringify(report));
  if (!report.ok) process.exitCode = 1;
}
