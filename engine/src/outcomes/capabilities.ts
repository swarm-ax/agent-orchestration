// Shared capability quarantine replay (orch_capabilities.py parity).
// Pure functions only: operates on already-loaded ledger rows with zero I/O or process calls.
import { pyIsPrintable, pyNonblank } from "../commands/landing/forge/forge-text.ts";
import { CAP, more, own, parseInstant } from "../supervision/text.ts";
import { BettingSREDetector, type DetectorTimestamp } from "./betting-detector.ts";

export * from "./betting-detector.ts";

export const CAPABILITY_FIELDS = ["executed_model", "effort", "service_tier", "tool_use"] as const;
export type CapabilityField = (typeof CAPABILITY_FIELDS)[number];
export type AsOfInput = string | bigint | number | { readonly ms: number } | null | undefined;
export const THETA_CAP = 0.1;
export const THRESHOLD = 100.0;
export const CLEAN_TO_CLEAR = 5;
export const CAPABILITY_FRACTIONS: readonly number[] = [0.15, 0.35, 0.6];

const EARLIEST_MICROS = -62_135_596_800_000_000;
const isCapField = (v: unknown): v is CapabilityField =>
  v === "executed_model" || v === "effort" || v === "service_tier" || v === "tool_use";

export type CapabilityQuarantine = {
  harness: string;
  provider: string;
  field: CapabilityField;
  change_point: DetectorTimestamp;
  clean_streak: number;
  advisory: string;
};
export type CapabilityState = ReadonlyMap<string, CapabilityQuarantine>;

type RowRecord = Readonly<Record<string, unknown>>;
type Indicator = 0 | 1;
type StampedRow = { stamp: number | bigint; harness: string; provider: string; row: RowRecord };

const asRecord = (v: unknown): RowRecord | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as RowRecord) : undefined;
const labelOf = (v: unknown): string | null =>
  typeof v === "string" && pyNonblank(v) && pyIsPrintable(v) ? v : null;
const evidenceTime = (v: unknown): number =>
  typeof v === "string" && !v.startsWith("0000")
    ? (parseInstant(v)?.micros ?? EARLIEST_MICROS)
    : EARLIEST_MICROS;
function resolveAsOf(asOf: AsOfInput): number | bigint | undefined {
  if (asOf === undefined || asOf === null) return undefined;
  if (typeof asOf === "number" || typeof asOf === "bigint") return asOf;
  return typeof asOf === "string" ? evidenceTime(asOf) : asOf.ms * 1000;
}
const isCapEvent = (ev: unknown): ev is "dispatch-check" | "failure" | "friction" =>
  ev === "dispatch-check" || ev === "failure" || ev === "friction";

function evidenceNames(row: RowRecord): Set<string> {
  const out = new Set<string>();
  for (const key of ["mismatches", "missing"] as const) {
    const arr = own(row, key);
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      const label = labelOf(item);
      if (label !== null) out.add(label);
    }
  }
  return out;
}

function stratumOf(row: RowRecord): readonly [string, string] | null {
  const harness = labelOf(own(row, "harness"));
  let provider = labelOf(own(row, "provider_instance")) ?? labelOf(own(row, "provider"));
  if (provider === null) {
    const eff = labelOf(own(row, "effective"));
    if (eff !== null && eff.includes(":") && eff.includes("@"))
      provider = labelOf(eff.slice(0, eff.indexOf(":")));
  }
  return harness !== null && provider !== null ? [harness, provider] : null;
}

function dispatchResult(raw: unknown, verified: unknown): string | null {
  if (raw === "ok" || raw === "verified" || raw === "mismatch" || raw === "unverified") return raw;
  return (raw === undefined || raw === null) && typeof verified === "boolean"
    ? verified
      ? "ok"
      : "unverified"
    : null;
}

const isCleanField = (field: CapabilityField, val: unknown): boolean =>
  field === "effort" ||
  field === "service_tier" ||
  labelOf(val) !== null ||
  (field === "tool_use" && val === true);

function dispatchObservations(row: RowRecord): Map<CapabilityField, Indicator> {
  const out = new Map<CapabilityField, Indicator>();
  const verified = own(row, "verified");
  const result = dispatchResult(own(row, "result"), verified);
  if (result === null) return out;
  const bad = evidenceNames(row);
  const ok = (result === "ok" || result === "verified") && verified !== false;
  for (const field of CAPABILITY_FIELDS) {
    if (bad.has(field) || (field === "executed_model" && bad.has("model"))) out.set(field, 1);
    else if (ok && isCleanField(field, own(row, field))) out.set(field, 0);
  }
  return out;
}

function observationsOf(row: RowRecord): Map<CapabilityField, Indicator> {
  const event = own(row, "event");
  if (event === "dispatch-check") return dispatchObservations(row);
  const out = new Map<CapabilityField, Indicator>();
  if (event === "failure") {
    const fields = evidenceNames(row);
    const direct = own(row, "field");
    const cap = own(row, "capability_field");
    for (const f of CAPABILITY_FIELDS)
      if (fields.has(f) || direct === f || cap === f) out.set(f, 1);
  } else if (event === "friction") {
    const cls = own(row, "failure_class");
    const cap = own(row, "capability_field");
    if ((cls === "tool" || cls === "unknown") && isCapField(cap)) out.set(cap, 1);
  }
  return out;
}

export const capabilityKey = (harness: string, provider: string, field: CapabilityField): string =>
  `${harness}\0${provider}\0${field}`;

function compareText(a: string, b: string): number {
  for (let i = 0; i < a.length && i < b.length;) {
    const ca = a.codePointAt(i) ?? 0;
    const cb = b.codePointAt(i) ?? 0;
    if (ca !== cb) return ca - cb;
    i += ca > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

const compareQuarantines = (a: CapabilityQuarantine, b: CapabilityQuarantine): number =>
  compareText(a.harness, b.harness) ||
  compareText(a.provider, b.provider) ||
  compareText(a.field, b.field);

/** Canonical predicate: true iff `row` is attributable negative capability evidence. */
export function isCapabilityEvidenceRow(row: unknown): boolean {
  const rec = asRecord(row);
  if (rec === undefined || stratumOf(rec) === null) return false;
  for (const ind of observationsOf(rec).values()) if (ind === 1) return true;
  return false;
}

/** Exact parity with Python `orch_capabilities.capability_failure(row)`. */
export function capabilityFailure(row: unknown): boolean {
  const rec = asRecord(row);
  return rec !== undefined && stratumOf(rec) !== null && observationsOf(rec).size > 0;
}

function applyRow(
  { harness, provider, row }: StampedRow,
  detectors: Map<string, BettingSREDetector>,
  state: Map<string, CapabilityQuarantine>,
): void {
  const obs = observationsOf(row);
  const isDispatch = own(row, "event") === "dispatch-check";
  for (const field of CAPABILITY_FIELDS) {
    const key = capabilityKey(harness, provider, field);
    const ind = obs.get(field);
    const active = state.get(key);
    if (active !== undefined) {
      if (ind === 0 && ++active.clean_streak === CLEAN_TO_CLEAR) {
        state.delete(key);
        detectors.get(key)?.reset();
      } else if (ind === 1 || (ind !== 0 && isDispatch)) active.clean_streak = 0;
      continue;
    }
    if (ind === undefined) continue;
    const det =
      detectors.get(key) ?? new BettingSREDetector(THETA_CAP, CAPABILITY_FRACTIONS, THRESHOLD);
    detectors.set(key, det);
    det.update(ind, labelOf(own(row, "ts")));
    if (det.triggered)
      state.set(key, {
        harness,
        provider,
        field,
        change_point: det.changePoint,
        clean_streak: 0,
        advisory: `${harness}/${provider} ${field} quarantined until five consecutive verified checks`,
      });
  }
}

export function capabilityState(
  rows: readonly unknown[],
  options?: { asOf?: AsOfInput; stamps?: ReadonlyMap<string, bigint> },
): CapabilityState {
  const cutoff = resolveAsOf(options?.asOf);
  const evidence: StampedRow[] = [];
  for (const item of rows) {
    const rec = asRecord(item);
    if (rec === undefined || !isCapEvent(own(rec, "event"))) continue;
    const stratum = stratumOf(rec);
    if (stratum === null) continue;
    const raw = own(rec, "ts");
    const stamp =
      (typeof raw === "string" ? options?.stamps?.get(raw) : undefined) ?? evidenceTime(raw);
    if (cutoff === undefined || stamp <= cutoff)
      evidence.push({ stamp, harness: stratum[0], provider: stratum[1], row: rec });
  }
  evidence.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0));
  const detectors = new Map<string, BettingSREDetector>();
  const state = new Map<string, CapabilityQuarantine>();
  for (const entry of evidence) applyRow(entry, detectors, state);
  return state;
}

export function quarantines(
  rows: readonly unknown[],
  options?: {
    asOf?: AsOfInput;
    stamps?: ReadonlyMap<string, bigint>;
    strata?: readonly (readonly [string, string])[] | null;
  },
): CapabilityState {
  const allowed = options?.strata
    ? new Set(options.strata.map(([h, p]) => `${h}\0${p}`))
    : undefined;
  const failures: unknown[] = [];
  const checks: unknown[] = [];
  for (const item of rows) {
    const rec = asRecord(item);
    const ev = rec === undefined ? undefined : own(rec, "event");
    if (rec === undefined || typeof ev !== "string" || !isCapEvent(ev)) continue;
    const isDispatch = ev === "dispatch-check";
    if (allowed !== undefined) {
      const s = stratumOf(rec);
      if (s === null || !allowed.has(`${s[0]}\0${s[1]}`)) continue;
    }
    (isDispatch ? checks : failures).push(rec);
  }
  return capabilityState([...failures, ...checks], options);
}

export const isQuarantined = (
  state: CapabilityState,
  harness: string,
  provider: string,
  field: CapabilityField,
): boolean => state.has(capabilityKey(harness, provider, field));

function bestAdvisory(state: CapabilityState, winner?: string): string | undefined {
  let best: CapabilityQuarantine | undefined;
  for (const entry of state.values()) {
    if (best === undefined) {
      best = entry;
      continue;
    }
    const diff =
      winner === undefined
        ? 0
        : Number(entry.provider !== winner) - Number(best.provider !== winner);
    if (diff < 0 || (diff === 0 && compareQuarantines(entry, best) < 0)) best = entry;
  }
  return best === undefined ? undefined : `advisory: ${best.advisory}`;
}

export const capabilityAdvisories = (
  rows: readonly unknown[],
  options?: { limit?: number; asOf?: AsOfInput },
): string[] => {
  if ((options?.limit ?? 1) <= 0) return [];
  const line = bestAdvisory(capabilityState(rows, { asOf: options?.asOf }));
  return line === undefined ? [] : [line];
};

export function selectCapabilityAdvisory(
  rows: readonly unknown[],
  options: {
    harness: string;
    providers: readonly string[];
    winnerProvider?: string;
    asOf?: AsOfInput;
  },
): string | undefined {
  if (options.harness === "" || options.providers.length === 0) return undefined;
  const strata = options.providers.map((p) => [options.harness, p] as const);
  return bestAdvisory(
    quarantines(rows, { asOf: options.asOf, strata }),
    options.winnerProvider ?? options.providers[0],
  );
}

export function probeCapabilityLines(
  rows: readonly unknown[],
  options?: { asOf?: AsOfInput; stamps?: ReadonlyMap<string, bigint>; full?: boolean },
): string[] {
  const lines = [...quarantines(rows, options).values()]
    .toSorted(compareQuarantines)
    .map(
      (e) =>
        `advisory: ${e.advisory} (${String(e.clean_streak)}/${String(CLEAN_TO_CLEAR)} consecutive verified checks)`,
    );
  return options?.full === true || lines.length <= CAP
    ? lines
    : [...lines.slice(0, CAP), more(lines.length - CAP)];
}

export type DiscoveryOptionDiff = {
  model: string;
  before: string[] | null;
  after: string[] | null;
};

export type DiscoveryDiff = {
  new_models: string[];
  removed_models: string[];
  changed_efforts: DiscoveryOptionDiff[];
  changed_tiers: DiscoveryOptionDiff[];
  broken_fields: CapabilityField[];
};

const discoveryMap = (value: unknown): RowRecord => asRecord(value) ?? {};
export const isPyTruthy = (v: unknown): boolean => {
  if (v === undefined || v === null || v === false || v === 0 || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  const rec = asRecord(v);
  return rec === undefined || Object.keys(rec).length > 0;
};
const pyOr = (a: unknown, b: unknown): unknown => (isPyTruthy(a) ? a : b);

function discoveryOptions(
  record: RowRecord,
  keys: readonly string[],
  itemKey: string,
): string[] | null {
  for (const key of keys) {
    const values = own(record, key);
    if (!Array.isArray(values)) continue;
    const names = new Set<string>();
    for (const item of values) {
      const rec = asRecord(item);
      const label = labelOf(rec !== undefined ? own(rec, itemKey) : item);
      if (label !== null) names.add(label);
    }
    return [...names].toSorted(compareText);
  }
  return null;
}

function discoveryPayload(snapshot: unknown): readonly [RowRecord, RowRecord] {
  const outer = discoveryMap(snapshot);
  const raw = Object.hasOwn(outer, "discovery") ? own(outer, "discovery") : snapshot;
  return [Array.isArray(raw) ? { models: raw } : discoveryMap(raw), outer];
}

function modelEntries(payload: RowRecord): readonly unknown[] | null {
  const candidates = [
    own(discoveryMap(own(payload, "result")), "data"),
    own(payload, "data"),
    own(payload, "models"),
  ];
  return candidates.find(Array.isArray) ?? null;
}

function modelLabel(entry: unknown): string | null {
  const rec = asRecord(entry);
  if (rec === undefined) return labelOf(entry);
  return labelOf(Object.keys(rec).length > 0 ? pyOr(own(rec, "id"), own(rec, "model")) : entry);
}

type DiscoveryEntry = readonly [string[] | null, string[] | null];

function parseDiscovery(snapshot: unknown): readonly [Map<string, DiscoveryEntry>, RowRecord] {
  const [payload, outer] = discoveryPayload(snapshot);
  const rawFields = Object.hasOwn(payload, "fields")
    ? own(payload, "fields")
    : own(outer, "fields");
  const fields = discoveryMap(rawFields);
  const providers = own(payload, "providers");
  const groups: readonly (readonly [unknown, unknown])[] = Array.isArray(providers)
    ? providers
        .filter((p) => asRecord(p) !== undefined)
        .map((p) => {
          const rec = p as RowRecord;
          return [
            pyOr(own(rec, "providerInstanceId"), own(rec, "id")),
            own(rec, "models"),
          ] as const;
        })
    : [[null, modelEntries(payload)]];
  const models = new Map<string, DiscoveryEntry>();
  for (const [provider, entries] of groups) {
    if (!Array.isArray(entries)) continue;
    const providerId = labelOf(provider);
    for (const entry of entries) {
      const rec = discoveryMap(entry);
      const model = modelLabel(entry);
      if (model === null || own(rec, "hidden") === true) continue;
      const name = providerId !== null ? `${providerId}:${model}` : model;
      models.set(name, [
        discoveryOptions(rec, ["efforts", "supportedReasoningEfforts"], "reasoningEffort"),
        discoveryOptions(rec, ["service_tiers", "serviceTiers"], "id"),
      ]);
    }
  }
  return [models, fields];
}

const sameOptions = (a: string[] | null, b: string[] | null): boolean =>
  a === null || b === null ? a === b : a.length === b.length && a.every((v, i) => v === b[i]);

/** Exact parity with Python `orch_capabilities.diff_discovery(expected, live)`. */
export function diffDiscovery(expected: unknown, live: unknown): DiscoveryDiff {
  const [before, expectedFields] = parseDiscovery(expected);
  const [after, liveFields] = parseDiscovery(live);
  const changedEfforts: DiscoveryOptionDiff[] = [];
  const changedTiers: DiscoveryOptionDiff[] = [];
  const common = [...before.keys()].filter((k) => after.has(k)).toSorted(compareText);
  for (const model of common) {
    const prev = before.get(model);
    const next = after.get(model);
    if (prev === undefined || next === undefined) continue;
    if (!sameOptions(prev[0], next[0]))
      changedEfforts.push({ model, before: prev[0], after: next[0] });
    if (!sameOptions(prev[1], next[1]))
      changedTiers.push({ model, before: prev[1], after: next[1] });
  }
  return {
    new_models: [...after.keys()].filter((k) => !before.has(k)).toSorted(compareText),
    removed_models: [...before.keys()].filter((k) => !after.has(k)).toSorted(compareText),
    changed_efforts: changedEfforts,
    changed_tiers: changedTiers,
    broken_fields: CAPABILITY_FIELDS.filter(
      (f) => own(expectedFields, f) === true && own(liveFields, f) !== true,
    ).toSorted(compareText),
  };
}

export type LoadDiscoveryResult = { ok: true; snapshot: unknown } | { ok: false; error: string };

const hasJsonSuffix = (path: string): boolean => {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 && base.slice(dot).toLowerCase() === ".json";
};

/**
 * Strict-JSON parity with Python `orch_capabilities.load_discovery(path, text=..., allow_pairs=...)`.
 * Non-standard JSON tokens (`NaN`, `Infinity`) fail to parse here; CLI callers defer them to Python.
 */
export function loadDiscovery(path: string, text: string, allowPairs = false): LoadDiscoveryResult {
  if (path.trim() === "") return { ok: false, error: "@" };
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(text);
  } catch {
    const first = text.trimStart()[0];
    if (allowPairs && !hasJsonSuffix(path) && first !== "{" && first !== "[")
      return { ok: true, snapshot: null };
    return { ok: false, error: `${path} (not valid JSON)` };
  }
  if (typeof snapshot !== "object" || snapshot === null)
    return { ok: false, error: `${path} (expected a JSON object or array)` };
  const [payload] = discoveryPayload(snapshot);
  if (Array.isArray(own(payload, "providers"))) return { ok: true, snapshot };
  const models = modelEntries(payload);
  if (models === null || models.some((entry) => modelLabel(entry) === null)) {
    return {
      ok: false,
      error: `${path} (expected a discovery payload with a providers or models list)`,
    };
  }
  return { ok: true, snapshot };
}

/** True iff the capture uses the T3 `providers` list shape. */
export const isT3Discovery = (snapshot: unknown): boolean =>
  Array.isArray(own(discoveryPayload(snapshot)[0], "providers"));

/** Exact parity with Python `orch_capabilities.discovery_pairs(snapshot, provider_allowed=...)`. */
export function discoveryPairs(
  snapshot: unknown,
  providerAllowed: (provider: RowRecord) => boolean,
): string[] {
  const [payload, outer] = discoveryPayload(snapshot);
  const providers = own(payload, "providers");
  const [models] = parseDiscovery(snapshot);
  if (Array.isArray(providers)) {
    const allowed = new Set<string>();
    for (const entry of providers) {
      const rec = asRecord(entry);
      if (rec === undefined) continue;
      const id = labelOf(pyOr(own(rec, "providerInstanceId"), own(rec, "id")));
      if (id !== null && providerAllowed(rec)) allowed.add(id);
    }
    return [...models.keys()].filter((pair) => {
      const cut = pair.indexOf(":");
      return allowed.has(cut < 0 ? pair : pair.slice(0, cut));
    });
  }
  const provider = labelOf(pyOr(own(payload, "provider"), own(outer, "provider"))) ?? "codex";
  return [...models.keys()].map((model) => `${provider}:${model}`);
}
