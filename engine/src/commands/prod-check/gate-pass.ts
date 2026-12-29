import { dirname, join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { parseInstant, shellQuote, type Instant } from "../../supervision/text.ts";
import type { PyJson } from "../landing/forge/py-json.ts";
import { localStamp } from "../ledger/clock.ts";
import { prepareCommandGate } from "../ledger/command-gate.ts";
import { indexedLedger } from "../ledger/gate-context.ts";
import type { Flags } from "../shared/argv.ts";
import { deferNow } from "../shared/result.ts";
import type { Scope } from "./host.ts";

const isoPattern = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,6})?(Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])?\Z`,
);
const startsDate = pythonRegex(String.raw`^[0-9]{4}`);

export function timestamp(raw: string): Instant | undefined {
  if (!startsDate.test(raw)) return undefined;
  if (!isoPattern.test(raw)) return deferNow("prod-check timestamp needs Python");
  if (raw.startsWith("0000")) return undefined;
  const value = parseInstant(raw);
  if (value !== undefined && !Number.isSafeInteger(value.micros))
    deferNow("prod-check timestamp outside microsecond range");
  return value;
}

export function text(flags: Flags, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

type GateTime = Pick<Instant, "iso" | "micros">;

/** Read the clock at most once so the decision and the recorded inputs use the same instant. */
export function gateClock(flags: Flags): () => GateTime {
  const at = new Date();
  let now: GateTime | undefined;
  return () => {
    if (now !== undefined) return now;
    const raw = text(flags, "--now");
    if (raw !== undefined && raw !== "") {
      const parsed = timestamp(raw);
      if (parsed?.offset !== true) return deferNow("prod-check --now needs Python");
      return (now = parsed);
    }
    const stamp = localStamp(at);
    const iso = stamp.slice(0, 19) + at.toISOString().slice(19, 23) + stamp.slice(-6);
    return (now = { iso, micros: at.getTime() * 1000 });
  };
}

type Production = {
  mode: unknown;
  windowMode: unknown;
  incident: string;
  until: Instant | undefined;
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

export const policyRepairAction = (repo: string): string =>
  `repair repo policy with orch.py policy --check --repo-dir ${shellQuote(repo)} before classifying this target`;

export function gatePass(
  flags: Flags,
  scope: Scope,
  root: string,
  patterns: string[],
  clock: () => GateTime,
  prod?: Production,
  holdReason?: string,
  omitInputs = false,
  strictHold = false,
): string[] {
  const indexed = indexedLedger(scope);
  const ledger =
    indexed ??
    (holdReason === undefined ? undefined : join(dirname(scope.assetsPath), "ledger.jsonl"));
  if (ledger === undefined) return [];
  const wallClock = (text(flags, "--now") ?? "") === "";
  const lockedClock = wallClock && prod === undefined;
  if (wallClock && scope.env.TZ !== process.env.TZ) return deferNow("the time zone needs Python");
  // For a non-production target Python samples the wall clock under the index lock.
  const time = lockedClock ? undefined : clock();
  const { inputs, grants } = productionGateInputs(flags, patterns, prod, time);
  // After locked admission, a telemetry error is a warning on the passing decision.
  return prepareCommandGate(scope, ledger, {
    gate: "prod-check",
    label: text(flags, "--target") ?? "",
    root,
    now: "",
    ...(time === undefined ? {} : { preciseNow: time.iso }),
    ...(holdReason === undefined ? {} : { hold: { reason: holdReason } }),
    ...(omitInputs ? { omitInputs: true, allowPolicyErrors: true } : {}),
    ...(strictHold ? { strictHold: true } : {}),
    inputs: omitInputs ? null : inputs,
    grants,
  })(() => true);
}
