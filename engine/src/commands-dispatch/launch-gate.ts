// Pause precheck and gate resolution helpers for `orch launch` (LN-4, #618).
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { withGatesLock } from "../commands-routing/plan-gate.ts";
import { withAssetsLock } from "../commands/assets/lock.ts";
import { removeMarkedFile, writeAtomic } from "../commands/board/snapshot.ts";
import { appendLine, hostLine, ledgerPath } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import { requireNoPause } from "./pause-check.ts";
import type { DispatchEnv } from "./result.ts";

export function checkLaunchPause(assetsPath: string, slug: string): void {
  requireNoPause(join(dirname(resolve(assetsPath)), "plans"), slug);
}

type GateEntry = { gate?: unknown; ref?: unknown; reason?: unknown; inputs?: unknown };

function readGateState(gatesIndex: string): Record<string, GateEntry> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(gatesIndex, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, GateEntry>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Acquire assets/gates locks and resolve any prior `launch:<repo>/spec-<digest20>` gate entry. */
export function finishLaunchLocks(specAbs: string, env: DispatchEnv): void {
  const assetsReal = resolve(env.assetsPath);
  withAssetsLock(assetsReal, () => undefined);
  const ledger = ledgerPath(assetsReal);
  const gatesIndex = existsSync(`${ledger}.gates.json`)
    ? `${ledger}.gates.json`
    : join(dirname(assetsReal), "ledger.jsonl.gates.json");
  if (!existsSync(gatesIndex)) return;
  let realSpec = specAbs;
  try {
    realSpec = realpathSync(specAbs);
  } catch {
    return;
  }
  const suffix = `/spec-${createHash("sha256").update(realSpec).digest("hex").slice(0, 20)}`;
  withGatesLock(gatesIndex, () => {
    const state = readGateState(gatesIndex);
    if (state === undefined) return;
    const matchKey = Object.keys(state).find((k) => k.startsWith("launch:") && k.endsWith(suffix));
    if (matchKey === undefined) return;
    const entry = state[matchKey];
    const ref = typeof entry?.ref === "string" ? entry.ref : "";
    const reason = entry?.inputs === null ? "resolved-unclassified" : "resolved-changed";
    const ts = `${new Date().toISOString().slice(0, 19)}+00:00`;
    const rowEnv = env.env ?? process.env;
    const realLedger = gatesIndex.slice(0, -".gates.json".length);
    const ver = skillVersion();
    const row = hostLine(rowEnv, (host) =>
      JSON.stringify({
        event: "gate",
        gate: "launch",
        ref,
        reason,
        ts,
        component: "skill:agent-orchestration",
        host_id: host,
        skill_version: ver,
      }),
    );
    appendLine(realLedger, row, false);
    delete state[matchKey];
    if (Object.keys(state).length === 0) removeMarkedFile(gatesIndex);
    else writeAtomic(gatesIndex, `${JSON.stringify(state)}\n`, 0o600);
  });
}
