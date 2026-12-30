import { dirname, join } from "node:path";

import type { Instant } from "../../supervision/text.ts";
import type { PyJson } from "../landing/forge/py-json.ts";
import { localStamp } from "../ledger/clock.ts";
import { prepareCommandGate } from "../ledger/command-gate.ts";
import { indexedLedger } from "../ledger/gate-context.ts";
import type { Flags } from "../shared/argv.ts";
import { deferNow } from "../shared/result.ts";
import type { policyAt, ProductionAssets, Scope } from "./host.ts";
import { explicitTime } from "./time.ts";

export { timestamp } from "./time.ts";

export function text(flags: Flags, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

type GateTime = Pick<Instant, "iso" | "micros"> & { local: boolean; wall: boolean };

/** Read the clock at most once so the decision and the recorded inputs use the same instant. */
export function gateClock(flags: Flags): () => GateTime {
  const at = new Date();
  let now: GateTime | undefined;
  return () => {
    if (now !== undefined) return now;
    const raw = text(flags, "--now");
    if (raw !== undefined && raw !== "") {
      const parsed = explicitTime(raw, at);
      if (parsed !== undefined) return (now = { ...parsed, local: !parsed.offset, wall: false });
    }
    const stamp = localStamp(at);
    const iso = stamp.slice(0, 19) + at.toISOString().slice(19, 23) + stamp.slice(-6);
    return (now = { iso, micros: at.getTime() * 1000, local: true, wall: true });
  };
}

type Production = {
  mode: unknown;
  windowMode: unknown;
  incident: string;
  until: Instant | undefined;
  assets?: ProductionAssets;
};

function productionGateInputs(
  flags: Flags,
  patterns: string[],
  prod: Production | undefined,
  time: GateTime | undefined,
): { inputs: Map<string, PyJson>; grants: Map<string, PyJson> } {
  const inputs = new Map<string, PyJson>([["policy", patterns.map<PyJson>((pattern) => pattern)]]);
  const grants = new Map<string, PyJson>();
  if (prod === undefined) return { inputs, grants };
  const { mode, windowMode, incident, until } = prod;
  inputs.set("mode", mode === "ask" || mode === "direct-on-incident" ? mode : "delegate");
  inputs.set("window_override", windowMode === "allow" ? "allow" : "ask");
  inputs.set("landed", flags.has("--landed"));
  inputs.set(
    "inside_window",
    until !== undefined && time !== undefined && time.micros < until.micros,
  );
  inputs.set("incident", incident);
  inputs.set("until", text(flags, "--observation-until") ?? null);
  if (flags.has("--plan-exception")) grants.set("exception", true);
  if (flags.has("--window-approved") || flags.has("--change-approved"))
    grants.set("override", true);
  return { inputs, grants };
}

function scopedTime(
  scope: Scope,
  clock: () => GateTime,
  ledger: string | undefined,
  prod: Production | undefined,
): GateTime | undefined {
  const needsLocalZone = scope.env.TZ !== process.env.TZ;
  if (ledger === undefined && (prod === undefined || !needsLocalZone)) return undefined;
  const sampled = clock();
  if (sampled.local && needsLocalZone) return deferNow("the time zone needs Python");
  // For a non-production target Python samples the wall clock under the index lock.
  return sampled.wall && prod === undefined ? undefined : sampled;
}

export function gatePass(
  flags: Flags,
  scope: Scope,
  root: string,
  patterns: string[] | undefined,
  clock: () => GateTime,
  prod?: Production,
  hold?: { reason: string; policy?: ReturnType<typeof policyAt> },
): string[] {
  const indexed = indexedLedger(scope);
  const ledger =
    indexed ?? (hold === undefined ? undefined : join(dirname(scope.assetsPath), "ledger.jsonl"));
  const time = scopedTime(scope, clock, ledger, prod);
  if (ledger === undefined) return [];
  const { inputs, grants } = productionGateInputs(flags, patterns ?? [], prod, time);
  const record = prepareCommandGate(scope, ledger, {
    gate: "prod-check",
    label: text(flags, "--target") ?? "",
    root,
    now: "",
    ...(time === undefined ? {} : { preciseNow: time.iso }),
    ...(hold === undefined ? {} : { hold: { reason: hold.reason } }),
    ...(hold?.policy === undefined ? {} : { policy: hold.policy }),
    ...(prod?.assets === undefined ? {} : { assets: prod.assets }),
    ...(patterns === undefined ? { omitInputs: true } : {}),
    inputs,
    grants,
  });
  // Any failure to record a hold is a warning. A pass can still defer until its locked admission.
  return hold === undefined ? record(() => true) : record();
}
