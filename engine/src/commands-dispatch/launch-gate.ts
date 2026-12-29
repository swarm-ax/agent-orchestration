// Pause precheck and gate resolution helpers for `orch launch` (LN-4, #618).
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { withAssetsLock } from "../commands/assets/lock.ts";
import { removeMarkedFile, writeAtomic } from "../commands/board/snapshot.ts";
import { gatesLockPath } from "../commands/landing/forge/state-files.ts";
import { gateDigest, gateLabel } from "../commands/ledger/gate-rows.ts";
import { appendLine, hostLine, ledgerPath, ROTATE_BYTES } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import { boundedLock } from "../commands/review/reviews-lock.ts";
import { pyJsonDumps } from "./launch-payload.ts";

type GateEntry = {
  gate?: unknown;
  ref?: unknown;
  reason?: unknown;
  inputs?: unknown;
  retry_after?: unknown;
};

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

/** Room the receipt row appended before gate resolution may take below the rotation size. */
const RECEIPT_HEADROOM = 64 * 1024;

type GateEnv = { cwd?: string; assetsPath: string };

/** The gate index this launch resolves against, and the suffix of its spec's gate key. */
export function resolveGateTarget(
  specAbs: string,
  env: GateEnv,
  explicitLedger?: string,
): { gatesIndex: string; realLedger: string; suffix: string } | undefined {
  const assetsReal = resolve(env.assetsPath);
  // Rotation is `launchGateLedger`'s call: this runs again after the receipt row is appended.
  const ledger =
    explicitLedger === undefined
      ? ledgerPath(assetsReal)
      : ledgerPath(resolve(env.cwd ?? process.cwd(), explicitLedger), true);
  const gatesIndex =
    explicitLedger !== undefined || existsSync(`${ledger}.gates.json`)
      ? `${ledger}.gates.json`
      : join(dirname(assetsReal), "ledger.jsonl.gates.json");
  if (!existsSync(gatesIndex)) return undefined;
  let realSpec = specAbs;
  try {
    realSpec = realpathSync(specAbs);
  } catch {
    return undefined;
  }
  return {
    gatesIndex,
    realLedger: gatesIndex.slice(0, -".gates.json".length),
    suffix: `/${gateLabel(`spec-${gateDigest(realSpec).slice(0, 20)}`)}`,
  };
}

const matchingGate = (state: Record<string, GateEntry>, suffix: string): string | undefined =>
  Object.keys(state).find((k) => k.startsWith("launch:") && k.endsWith(suffix));

/** Read before any write: the ledger gate resolution will append to, if it will. */
export function launchGateLedger(
  specAbs: string,
  env: GateEnv,
  explicitLedger?: string,
): { realLedger: string; needsRotation: boolean } | undefined {
  const target = resolveGateTarget(specAbs, env, explicitLedger);
  if (target === undefined) return undefined;
  const state = readGateState(target.gatesIndex);
  if (state === undefined || matchingGate(state, target.suffix) === undefined) return undefined;
  const size = lstatSync(target.realLedger, { throwIfNoEntry: false })?.size ?? 0;
  return { realLedger: target.realLedger, needsRotation: size >= ROTATE_BYTES - RECEIPT_HEADROOM };
}

/** The static probe in Python opens this lock even if Codex rejects the resolved offer. */
export function finishStaticProbe(env: GateEnv): void {
  withAssetsLock(resolve(env.cwd ?? process.cwd(), env.assetsPath), () => undefined);
}

/** Resolve the launch gate after publishing its payload, with best-effort telemetry. */
export function finishLaunchLocks(
  specAbs: string,
  env: GateEnv & { env?: Readonly<Record<string, string | undefined>> | undefined },
  explicitLedger?: string,
  nowStamp?: string,
  resumeGate?: string | null,
): string | undefined {
  try {
    const target = resolveGateTarget(specAbs, env, explicitLedger);
    if (target === undefined) return undefined;
    const { gatesIndex, realLedger, suffix } = target;
    boundedLock(30).lock(gatesLockPath(gatesIndex), (): boolean => {
      const state = readGateState(gatesIndex);
      if (state === undefined) return false;
      const matchKey =
        resumeGate === undefined ? matchingGate(state, suffix) : (resumeGate ?? undefined);
      if (matchKey === undefined) {
        if (Object.keys(state).length === 0) removeMarkedFile(gatesIndex);
        return false;
      }
      const entry = state[matchKey];
      if (
        resumeGate !== undefined &&
        (entry?.inputs !== null || (entry.retry_after ?? null) !== null)
      )
        return false;
      const ref = typeof entry?.ref === "string" ? entry.ref : "";
      const reason = entry?.inputs === null ? "resolved-unclassified" : "resolved-changed";
      const ts = nowStamp ?? `${new Date().toISOString().slice(0, 19)}+00:00`;
      const rowEnv = env.env ?? process.env;
      const ver = skillVersion();
      const row = hostLine(
        rowEnv,
        (host) =>
          JSON.stringify({
            event: "gate",
            gate: "launch",
            ref,
            reason,
            ts,
            component: "skill:agent-orchestration",
            host_id: host,
            idempotency_key: crypto.randomUUID().replaceAll("-", ""),
            skill_version: ver,
          }) + "\n",
      );
      appendLine(realLedger, row, false);
      delete state[matchKey];
      if (Object.keys(state).length === 0) removeMarkedFile(gatesIndex);
      else writeAtomic(gatesIndex, `${pyJsonDumps(state)}\n`, 0o600);
      return true;
    });
  } catch {
    return "note: gate telemetry could not be recorded; restore the local ledger and gate index";
  }
  return undefined;
}
