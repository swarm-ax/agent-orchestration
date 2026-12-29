// Narrow `GatePorts` adapter for plain `defer` (avoids pulling `landing/forge/entry.ts` into native builds).
import { nodeLocks } from "../commands/landing/forge/node-locks.ts";
import { nodeStateFiles } from "../commands/landing/forge/state-files.ts";
import { instant } from "../commands/ledger/gate-rows.ts";
import {
  GATE_RECORD_WARNING,
  recordGate,
  type Gate,
  type GatePorts,
} from "../commands/ledger/gate-state.ts";
import { AppendFailed } from "../commands/ledger/store.ts";
import { Defer, deferralReason, installedVersion } from "../commands/review/node-round-helpers.ts";
import { reviewWriter } from "../commands/review/review-append.ts";
import type { YamlMap } from "../core/yaml.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export { GATE_RECORD_WARNING, recordGate, type Gate };
const pause = new Int32Array(new SharedArrayBuffer(4));
const sleep = (s: number): void => void Atomics.wait(pause, 0, 0, Math.max(0, s * 1000));

export function parseGateStamp(iso: string): { stamp: string; micros: number } {
  const parsed = instant(iso);
  return parsed ? { stamp: iso, micros: parsed.micros } : deferNow("cannot parse gate timestamp");
}

const writer = (ledger: string, assets: { map: YamlMap; text: string }, env: RoutingEnv) =>
  reviewWriter(ledger, assets, { env: env.env, skillVersion: installedVersion() });

export const checkDeferWriter = (
  ledger: string,
  assets: { map: YamlMap; text: string },
  env: RoutingEnv,
): void => writer(ledger, assets, env).check();

export function deferGatePorts(
  ledger: string,
  assets: { map: YamlMap; text: string },
  env: RoutingEnv,
  notes: string[],
  capMarks?: readonly string[],
): GatePorts {
  return gatePorts(ledger, assets, env.cwd, env.env, notes, undefined, capMarks);
}

export function gatePorts(
  ledger: string,
  assets: { map: YamlMap; text: string },
  cwd: string,
  vars: RoutingEnv["env"],
  notes: string[],
  beforeLock?: () => void,
  capMarks?: readonly string[],
): GatePorts {
  return {
    files: nodeStateFiles(cwd),
    locks: nodeLocks({ sleep }, beforeLock),
    ledger,
    print: (line) => notes.push(line),
    clock: { monotonic: () => performance.now() / 1000, sleep },
    append: (row, comp) => {
      try {
        const write = reviewWriter(ledger, assets, { env: vars, skillVersion: installedVersion() });
        const refShadow = capMarks?.map((current) => ({
          reader: "cap",
          current,
          shadow: "unresolved",
        }));
        const event =
          refShadow !== undefined && refShadow.length > 0 ? { ...row, ref_shadow: refShadow } : row;
        const held = write(event, () => undefined, undefined, comp);
        if (held !== undefined) throw new AppendFailed(`gate append held: ${held}`);
      } catch (error) {
        if (error instanceof AppendFailed) throw error;
        if (error instanceof Defer || deferralReason(error) !== undefined)
          throw new AppendFailed((error as Error).message, { cause: error });
        throw error;
      }
    },
  };
}

export const isSharedDefer = (error: unknown): string | undefined =>
  deferralReason(error) ??
  (error instanceof Error && error.constructor.name === "Deferral" ? error.message : undefined);
