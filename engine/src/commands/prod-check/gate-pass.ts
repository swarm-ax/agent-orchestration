import { pythonRegex } from "../../parity/regex.ts";
import { parseInstant, type Instant } from "../../supervision/text.ts";
import type { PyJson } from "../landing/forge/py-json.ts";
import { flagStamp, localStamp } from "../ledger/clock.ts";
import { indexedLedger, prepareCommandGate } from "../ledger/command-gate.ts";
import type { Flags } from "../shared/argv.ts";
import { deferNow } from "../shared/result.ts";
import type { Scope } from "./host.ts";

const iso = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,6})?(Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])?\Z`,
);
const startsDate = pythonRegex(String.raw`^[0-9]{4}`);

export function timestamp(raw: string): Instant | undefined {
  if (!startsDate.test(raw)) return undefined;
  if (!iso.test(raw)) return deferNow("prod-check timestamp needs Python");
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

function clock(flags: Flags, scope: Scope): { now: string; micros: number } {
  const raw = text(flags, "--now");
  if (raw !== undefined && raw !== "") {
    const when = timestamp(raw);
    if (when?.offset !== true) return deferNow("prod-check --now needs Python");
    const end = raw.endsWith("Z") ? raw.length - 1 : raw.length - 6;
    const stamp = flagStamp(raw.slice(0, 19) + raw.slice(end));
    return { now: stamp.slice(0, 19) + raw.slice(19, end) + stamp.slice(-6), micros: when.micros };
  }
  if (scope.env.TZ !== process.env.TZ) return deferNow("the time zone needs Python");
  const at = new Date();
  const stamp = localStamp(at);
  return {
    now: stamp.slice(0, 19) + at.toISOString().slice(19, 23) + stamp.slice(-6),
    micros: at.getTime() * 1000,
  };
}

type Production = {
  mode: unknown;
  windowMode: unknown;
  incident: string;
  until: Instant | undefined;
};

export function gatePass(
  flags: Flags,
  scope: Scope,
  root: string,
  patterns: string[],
  prod?: Production,
): () => string[] {
  const ledger = indexedLedger(scope);
  if (ledger === undefined) return () => [];
  const { now, micros } = clock(flags, scope);
  const inputs = new Map<string, PyJson>([["policy", patterns.map<PyJson>((pattern) => pattern)]]);
  const grants = new Map<string, PyJson>();
  if (prod !== undefined) {
    const { mode, windowMode, incident, until } = prod;
    inputs.set("mode", mode === "ask" || mode === "direct-on-incident" ? mode : "delegate");
    inputs.set("window_override", windowMode === "allow" ? "allow" : "ask");
    inputs.set("landed", flags.has("--landed"));
    inputs.set("inside_window", until !== undefined && micros < until.micros);
    inputs.set("incident", incident);
    inputs.set("until", text(flags, "--observation-until") ?? null);
    if (flags.has("--plan-exception")) grants.set("exception", true);
    if (flags.has("--window-approved") || flags.has("--change-approved"))
      grants.set("override", true);
  }
  return prepareCommandGate(scope, ledger, {
    gate: "prod-check",
    label: text(flags, "--target") ?? "",
    root,
    now,
    inputs,
    grants,
  });
}
