// Narrow `GatePorts` adapter for plain `defer` (avoids pulling `landing/forge/entry.ts` into native builds).
import { nodeLocks } from "../commands/landing/forge/node-locks.ts";
import type { PyJson } from "../commands/landing/forge/py-json.ts";
import { nodeStateFiles } from "../commands/landing/forge/state-files.ts";
import { instant } from "../commands/ledger/gate-rows.ts";
import { recordGate, type Gate, type GatePorts } from "../commands/ledger/gate-state.ts";
import { AppendFailed } from "../commands/ledger/store.ts";
import { Defer, deferralReason, installedVersion } from "../commands/review/node-round-helpers.ts";
import { reviewWriter } from "../commands/review/review-append.ts";
import type { YamlMap } from "../core/yaml.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export { recordGate, type Gate };
const pause = new Int32Array(new SharedArrayBuffer(4));
const sleep = (s: number): void => void Atomics.wait(pause, 0, 0, Math.max(0, s * 1000));
const toMap = (r: Record<string, string>) => new Map<string, PyJson>(Object.entries(r)) as never;

export function parseGateStamp(iso: string): { stamp: string; micros: number } {
  const parsed = instant(iso);
  return parsed ? { stamp: iso, micros: parsed.micros } : deferNow("cannot parse gate timestamp");
}

export const deferRealpath = (ledger: string, env: RoutingEnv): string =>
  nodeStateFiles(env.cwd).realpath(ledger);

export function checkDeferWriter(
  ledger: string,
  assets: { map: YamlMap; text: string },
  env: RoutingEnv,
): void {
  reviewWriter(ledger, assets, { env: env.env, skillVersion: installedVersion() }).check();
}

export function deferGatePorts(
  ledger: string,
  assets: { map: YamlMap; text: string },
  env: RoutingEnv,
  notes: string[],
): GatePorts {
  return {
    files: nodeStateFiles(env.cwd),
    locks: nodeLocks({ sleep }),
    ledger,
    print: (line) => notes.push(line),
    clock: { monotonic: () => performance.now() / 1000, sleep },
    append: (row, comp) => {
      try {
        const write = reviewWriter(ledger, assets, {
          env: env.env,
          skillVersion: installedVersion(),
        });
        const held = write(toMap(row), () => undefined, undefined, comp && toMap(comp));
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
